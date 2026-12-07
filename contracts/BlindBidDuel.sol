// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint16, ebool, externalEuint16} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title BlindBidDuel — sealed-bid bluffing duel on encrypted state
/// @notice Two players, five rounds. Every round the contract draws an encrypted
/// prize (16–47 points) on-chain before anyone bids. Both players submit encrypted
/// bids from an encrypted budget of 100 chips. The higher bid wins the prize and
/// pays its own bid; the losing bid is never revealed to anyone, ever. Budgets and
/// scores stay encrypted for the whole match and are only made publicly decryptable
/// after the final round. On a transparent chain this game collapses: bids would be
/// copied/front-run and the prize would be known before bidding.
///
/// @notice Fairness / liveness extras:
/// - AFK timeout: each round has a block deadline. After it, anyone may claim the
///   timeout — the sole bidder wins the round (and pays their bid); if nobody bid,
///   the round is void and the prize is discarded. Late bids are rejected.
/// - Peek: once per match, a player may decrypt a single derived bit about the
///   current prize ("prize >= 32?") via selective ACL (`FHE.allow` on the bit only).
///   The prize value itself is never revealed early.
contract BlindBidDuel is ZamaEthereumConfig {
    uint16 public constant START_BUDGET = 100;
    uint8 public constant TOTAL_ROUNDS = 5;
    /// @notice Blocks a round stays open for bidding (~20 min on Sepolia).
    uint256 public constant ROUND_TIMEOUT_BLOCKS = 100;
    /// @notice Peek threshold: the hint bit is `prize >= PEEK_THRESHOLD`.
    uint16 public constant PEEK_THRESHOLD = 32;

    enum Phase {
        Waiting,
        Bidding,
        Finished
    }

    struct Match {
        address playerA;
        address playerB;
        Phase phase;
        uint8 round; // 1..TOTAL_ROUNDS
        uint256 roundDeadlineBlock;
        euint16 budgetA;
        euint16 budgetB;
        euint16 scoreA;
        euint16 scoreB;
        euint16 prize; // current round prize, encrypted
        euint16 bidA;
        euint16 bidB;
        bool hasBidA;
        bool hasBidB;
        bool peekUsedA;
        bool peekUsedB;
        ebool peekHintA; // decryptable by playerA only, once peeked
        ebool peekHintB; // decryptable by playerB only, once peeked
        ebool lastAWon; // publicly decryptable after resolve
        euint16 lastPrize; // publicly decryptable after resolve
        bool lastRoundVoid; // true when the last round ended by timeout with no bids
    }

    mapping(uint256 => Match) private _matches;
    uint256 public nextMatchId;

    event MatchCreated(uint256 indexed matchId, address indexed playerA);
    event MatchJoined(uint256 indexed matchId, address indexed playerB);
    event RoundStarted(uint256 indexed matchId, uint8 round, uint256 deadlineBlock);
    event BidPlaced(uint256 indexed matchId, uint8 round, address indexed player);
    event PeekUsed(uint256 indexed matchId, uint8 round, address indexed player);
    event RoundResolved(uint256 indexed matchId, uint8 round);
    event RoundTimeoutClaimed(uint256 indexed matchId, uint8 round, address winner); // winner == address(0) => void
    event MatchFinished(uint256 indexed matchId);

    function createMatch() external returns (uint256 matchId) {
        matchId = nextMatchId++;
        Match storage m = _matches[matchId];
        m.playerA = msg.sender;
        m.phase = Phase.Waiting;
        m.budgetA = FHE.asEuint16(START_BUDGET);
        m.scoreA = FHE.asEuint16(0);
        FHE.allowThis(m.budgetA);
        FHE.allow(m.budgetA, msg.sender);
        FHE.allowThis(m.scoreA);
        FHE.allow(m.scoreA, msg.sender);
        emit MatchCreated(matchId, msg.sender);
    }

    function joinMatch(uint256 matchId) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Waiting, "not waiting");
        require(msg.sender != m.playerA, "cannot join own match");
        m.playerB = msg.sender;
        m.budgetB = FHE.asEuint16(START_BUDGET);
        m.scoreB = FHE.asEuint16(0);
        FHE.allowThis(m.budgetB);
        FHE.allow(m.budgetB, msg.sender);
        FHE.allowThis(m.scoreB);
        FHE.allow(m.scoreB, msg.sender);
        m.phase = Phase.Bidding;
        m.round = 1;
        _startRound(m, matchId);
        emit MatchJoined(matchId, msg.sender);
    }

    /// @notice Submit an encrypted bid for the current round. Bids above the
    /// player's encrypted budget are clamped to the budget (all-in) inside FHE,
    /// so the contract never learns the budget either.
    function bid(uint256 matchId, externalEuint16 inputBid, bytes calldata inputProof) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Bidding, "not bidding");
        require(block.number <= m.roundDeadlineBlock, "round expired");
        euint16 raw = FHE.fromExternal(inputBid, inputProof);
        if (msg.sender == m.playerA) {
            require(!m.hasBidA, "already bid");
            m.bidA = FHE.select(FHE.le(raw, m.budgetA), raw, m.budgetA);
            FHE.allowThis(m.bidA);
            FHE.allow(m.bidA, msg.sender); // bidder may re-check own bid; nobody else
            m.hasBidA = true;
        } else if (msg.sender == m.playerB) {
            require(!m.hasBidB, "already bid");
            m.bidB = FHE.select(FHE.le(raw, m.budgetB), raw, m.budgetB);
            FHE.allowThis(m.bidB);
            FHE.allow(m.bidB, msg.sender);
            m.hasBidB = true;
        } else {
            revert("not a player");
        }
        emit BidPlaced(matchId, m.round, msg.sender);
    }

    /// @notice Peek: once per match, decrypt a single bit about the current prize
    /// ("prize >= 32?"). Only the derived bit is ACL'd to the peeking player; the
    /// prize value stays encrypted and the opponent learns nothing.
    function peek(uint256 matchId) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Bidding, "not bidding");
        require(block.number <= m.roundDeadlineBlock, "round expired");
        ebool hint = FHE.ge(m.prize, FHE.asEuint16(PEEK_THRESHOLD));
        if (msg.sender == m.playerA) {
            require(!m.peekUsedA, "peek already used");
            m.peekUsedA = true;
            m.peekHintA = hint;
            FHE.allowThis(m.peekHintA);
            FHE.allow(m.peekHintA, msg.sender);
        } else if (msg.sender == m.playerB) {
            require(!m.peekUsedB, "peek already used");
            m.peekUsedB = true;
            m.peekHintB = hint;
            FHE.allowThis(m.peekHintB);
            FHE.allow(m.peekHintB, msg.sender);
        } else {
            revert("not a player");
        }
        emit PeekUsed(matchId, m.round, msg.sender);
    }

    /// @notice Resolve the round once both bids are in. Only the prize and the
    /// winner flag become publicly decryptable; both bid amounts stay secret.
    function resolveRound(uint256 matchId) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Bidding, "not bidding");
        require(m.hasBidA && m.hasBidB, "bids missing");

        ebool aWon = FHE.gt(m.bidA, m.bidB);
        ebool bWon = FHE.gt(m.bidB, m.bidA);
        euint16 zero = FHE.asEuint16(0);

        // Winner pays own bid and gains the prize; ties pay nothing and gain nothing.
        m.budgetA = FHE.sub(m.budgetA, FHE.select(aWon, m.bidA, zero));
        m.budgetB = FHE.sub(m.budgetB, FHE.select(bWon, m.bidB, zero));
        m.scoreA = FHE.add(m.scoreA, FHE.select(aWon, m.prize, zero));
        m.scoreB = FHE.add(m.scoreB, FHE.select(bWon, m.prize, zero));

        m.lastRoundVoid = false;
        _publishResult(m, aWon);
        emit RoundResolved(matchId, m.round);
        _advance(m, matchId);
    }

    /// @notice Claim the round after its deadline when at most one bid arrived.
    /// The sole bidder wins the prize and pays their bid; with no bids the round
    /// is void (prize discarded, nobody pays). Callable by anyone.
    function claimTimeout(uint256 matchId) external {
        Match storage m = _matches[matchId];
        require(m.phase == Phase.Bidding, "not bidding");
        require(block.number > m.roundDeadlineBlock, "round not expired");
        require(!(m.hasBidA && m.hasBidB), "both bid: use resolveRound");

        address winner = address(0);
        ebool aWon = FHE.asEbool(false);
        if (m.hasBidA) {
            winner = m.playerA;
            aWon = FHE.asEbool(true);
            m.budgetA = FHE.sub(m.budgetA, m.bidA);
            m.scoreA = FHE.add(m.scoreA, m.prize);
        } else if (m.hasBidB) {
            winner = m.playerB;
            m.budgetB = FHE.sub(m.budgetB, m.bidB);
            m.scoreB = FHE.add(m.scoreB, m.prize);
        }
        m.lastRoundVoid = winner == address(0);
        _publishResult(m, aWon);
        emit RoundTimeoutClaimed(matchId, m.round, winner);
        _advance(m, matchId);
    }

    function _publishResult(Match storage m, ebool aWon) internal {
        FHE.allowThis(m.budgetA);
        FHE.allow(m.budgetA, m.playerA);
        FHE.allowThis(m.budgetB);
        FHE.allow(m.budgetB, m.playerB);
        FHE.allowThis(m.scoreA);
        FHE.allow(m.scoreA, m.playerA);
        FHE.allowThis(m.scoreB);
        FHE.allow(m.scoreB, m.playerB);

        m.lastAWon = FHE.makePubliclyDecryptable(aWon);
        m.lastPrize = FHE.makePubliclyDecryptable(m.prize);
        FHE.allowThis(m.lastAWon);
        FHE.allowThis(m.lastPrize);
    }

    function _advance(Match storage m, uint256 matchId) internal {
        m.hasBidA = false;
        m.hasBidB = false;
        if (m.round >= TOTAL_ROUNDS) {
            m.phase = Phase.Finished;
            m.scoreA = FHE.makePubliclyDecryptable(m.scoreA);
            m.scoreB = FHE.makePubliclyDecryptable(m.scoreB);
            FHE.allowThis(m.scoreA);
            FHE.allowThis(m.scoreB);
            emit MatchFinished(matchId);
        } else {
            m.round += 1;
            _startRound(m, matchId);
        }
    }

    function _startRound(Match storage m, uint256 matchId) internal {
        m.roundDeadlineBlock = block.number + ROUND_TIMEOUT_BLOCKS;
        _drawPrize(m);
        emit RoundStarted(matchId, m.round, m.roundDeadlineBlock);
    }

    function _drawPrize(Match storage m) internal {
        // Encrypted on-chain randomness, drawn before bidding opens.
        // Bounded random uses a power-of-two bound: prize = 16 + [0,32) = 16..47.
        m.prize = FHE.add(FHE.asEuint16(16), FHE.randEuint16(32));
        FHE.allowThis(m.prize);
    }

    // ---- views (handles only; decryption rights enforced by FHE ACL) ----
    function getMatch(uint256 matchId)
        external
        view
        returns (
            address playerA,
            address playerB,
            Phase phase,
            uint8 round,
            bool hasBidA,
            bool hasBidB,
            uint256 roundDeadlineBlock,
            bool peekUsedA,
            bool peekUsedB,
            bool lastRoundVoid
        )
    {
        Match storage m = _matches[matchId];
        return (
            m.playerA,
            m.playerB,
            m.phase,
            m.round,
            m.hasBidA,
            m.hasBidB,
            m.roundDeadlineBlock,
            m.peekUsedA,
            m.peekUsedB,
            m.lastRoundVoid
        );
    }

    function getBudget(uint256 matchId, bool isA) external view returns (euint16) {
        return isA ? _matches[matchId].budgetA : _matches[matchId].budgetB;
    }

    function getScore(uint256 matchId, bool isA) external view returns (euint16) {
        return isA ? _matches[matchId].scoreA : _matches[matchId].scoreB;
    }

    function getLastResult(uint256 matchId) external view returns (ebool aWon, euint16 prize) {
        Match storage m = _matches[matchId];
        return (m.lastAWon, m.lastPrize);
    }

    /// @notice The peek hint handle for a player (decryptable by that player only).
    function getPeekHint(uint256 matchId, bool isA) external view returns (ebool) {
        return isA ? _matches[matchId].peekHintA : _matches[matchId].peekHintB;
    }
}
