# BlindBidDuel — Sealed-Bid Bluffing Duel on FHE

A two-player sealed-bid bluffing game built on fully homomorphic encryption
(Zama FHEVM), made for **Zama Developer Program Season 5 — Confidential Gaming**.

**▶ Play it:** https://zdantea.github.io/blindbidduel/
**Contract (Ethereum Sepolia):** [`0x0ca0b8bC1ae8Be4cD64e7c8009aC031E5C57709E`](https://sepolia.etherscan.io/address/0x0ca0b8bC1ae8Be4cD64e7c8009aC031E5C57709E)
**Deploy tx:** `0x0ef5fe06084dc2d4dc2685941d02608a03164272cac2f89647828cdb75648126`
**▶ Pitch video:** https://youtu.be/zdcaXtB94Z0
**X post:** https://x.com/onegoerli/status/2130889236090065346

## How to play

1. Two players, **5 rounds**, each starts with an **encrypted budget of 100 chips**.
2. Every round the contract draws an **encrypted prize (16–47 points)** on-chain
   (`FHE.randEuint16(32) + 16`) *before* bidding opens. Nobody knows the value —
   not the players, not the contract host.
3. Both players submit **encrypted bids**. The higher bid wins the prize and pays
   its own bid (`FHE.gt` + `FHE.select`); bids above budget clamp to all-in inside
   FHE. **The losing bid is never revealed to anyone, ever.**
4. **Peek** (once per match): decrypt a single derived bit — "prize ≥ 32?" — via
   selective ACL (`FHE.allow` on the bit only). The prize itself stays secret.
5. **AFK timeout:** rounds expire after 100 blocks; anyone can claim the timeout —
   the sole bidder wins, or the round is void if nobody bid.
6. After round 5 both scores become publicly decryptable, so the champion is
   verifiable by anyone.

No opponent handy? **Play demo vs Bot** on the page: a bot testnet wallet joins
your match and bids with a simple strategy (mid bids, late-round pressure,
occasional lowball bluff, one Peek in round 3). Every bot action is a real
encrypted on-chain transaction.

## Why FHE is load-bearing ("collapses if public")

| State | Transparent chain | With FHE |
|---|---|---|
| Bid | Opponent reads it and bids +1; bluffing impossible | Ciphertext; contract compares ciphertexts; losing bid never revealed |
| Prize | Known before bidding → trivial optimal bid | Drawn encrypted on-chain; revealed only after resolution |
| Budget | Opponent knows when you are broke | Encrypted; over-budget bids clamp inside FHE without leaking budget |
| Score | Endgame becomes public arithmetic | Encrypted all match; public only after round 5 |
| Peek hint | A hint would reveal the prize | One derived bit, ACL'd to one player only |

Fairness: the prize is drawn by on-chain FHE randomness before bids open and
revealed after the round resolves — the ordering is checkable on Etherscan
(`RoundStarted` → `BidPlaced` ×2 → `RoundResolved`). No host can change the
number after seeing your bid, because the host never sees it either.

## Architecture

```
Browser (index.html / app.js / style.css — static, GitHub Pages)
 ├─ ethers v6 (CDN) ............ wallet, txs, events, read-only RPC fallback
 ├─ @zama-fhe/relayer-sdk ...... FHE input encryption, EIP-712 user-decrypt,
 │                                public decrypt of prize/winner/final scores
 └─ app.js ..................... lobby, match state machine UI, demo-vs-bot
        │
        ▼
contracts/BlindBidDuel.sol ...... encrypted budgets/scores/prize/bids (euint16),
                                   FHE.gt/le/select/add/sub, makePubliclyDecryptable
                                   for prize + winner flag + final scores only
```

- **Offline simulation fallback:** if the relayer SDK cannot initialise in a
  given browser, the page offers a local simulation with identical rules,
  clearly labeled.
- Tie handling note: the contract publishes only "did A win" + the prize. The
  UI tells you whether *you* won by decrypting your own score delta; a tie and
  an opponent win look identical from outside — which is exactly the point of
  sealed bids. Final scores settle everything publicly.

## Repository layout

```
index.html, app.js, style.css   frontend (served by GitHub Pages)
contracts/BlindBidDuel.sol      FHEVM contract source
test/BlindBidDuel.ts            Hardhat tests (7/7 passing on FHEVM mock)
```

## Run locally

```bash
python3 -m http.server 8931
# open http://localhost:8931 with MetaMask on Ethereum Sepolia
```

Get free Sepolia ETH from the Google Cloud faucet
(cloud.google.com/application/web3/faucet/ethereum/sepolia).
Testnet only — no real funds anywhere in this project.

## Status

- ✅ Contract deployed + smoke-tested on Sepolia; 7/7 local FHEVM mock tests pass.
- ✅ Frontend live on GitHub Pages: lobby, encrypted bidding, Peek,
  resolve/timeout, public results, demo-vs-bot, offline simulation fallback.
- ✅ Pitch video (88s) + X post published 10 Dec 2026; Zama Season 5 submission in progress (deadline 14 Dec 2026).
