import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { mine } from "@nomicfoundation/hardhat-network-helpers";
import { ethers, fhevm } from "hardhat";
import { BlindBidDuel, BlindBidDuel__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

type Signers = { deployer: HardhatEthersSigner; alice: HardhatEthersSigner; bob: HardhatEthersSigner };

describe("BlindBidDuel", function () {
  let signers: Signers;
  let duel: BlindBidDuel;
  let duelAddress: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = { deployer: ethSigners[0], alice: ethSigners[1], bob: ethSigners[2] };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    const factory = (await ethers.getContractFactory("BlindBidDuel")) as BlindBidDuel__factory;
    duel = (await factory.deploy()) as BlindBidDuel;
    duelAddress = await duel.getAddress();
  });

  async function encBid(signer: HardhatEthersSigner, value: number) {
    return fhevm.createEncryptedInput(duelAddress, signer.address).add16(value).encrypt();
  }

  async function budgetOf(isA: boolean) {
    return fhevm.userDecryptEuint(
      FhevmType.euint16,
      await duel.getBudget(0, isA),
      duelAddress,
      isA ? signers.alice : signers.bob,
    );
  }

  async function scoreOf(isA: boolean) {
    return fhevm.userDecryptEuint(
      FhevmType.euint16,
      await duel.getScore(0, isA),
      duelAddress,
      isA ? signers.alice : signers.bob,
    );
  }

  async function playRound(bidA: number, bidB: number) {
    const a = await encBid(signers.alice, bidA);
    await (await duel.connect(signers.alice).bid(0, a.handles[0], a.inputProof)).wait();
    const b = await encBid(signers.bob, bidB);
    await (await duel.connect(signers.bob).bid(0, b.handles[0], b.inputProof)).wait();
    await (await duel.connect(signers.alice).resolveRound(0)).wait();
  }

  it("plays a full round: higher sealed bid wins the encrypted prize, budgets stay secret", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    await playRound(30, 20);

    // Alice won: budget 100-30=70, score = prize (16..47). Bob: budget untouched, score 0.
    expect(await budgetOf(true)).to.eq(70);
    expect(await budgetOf(false)).to.eq(100);
    expect(await scoreOf(true)).to.be.gte(16).and.lte(47);
    expect(await scoreOf(false)).to.eq(0);

    const m = await duel.getMatch(0);
    expect(m.round).to.eq(2); // next round started
    expect(m.lastRoundVoid).to.eq(false);
  });

  it("clamps an over-budget bid to all-in instead of leaking the budget", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    await playRound(500, 10); // Alice bids over her 100 budget

    expect(await budgetOf(true)).to.eq(0); // clamped to 100, won, paid 100
  });

  it("tie round: nobody pays, nobody scores", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    await playRound(20, 20);

    expect(await budgetOf(true)).to.eq(100);
    expect(await budgetOf(false)).to.eq(100);
    expect(await scoreOf(true)).to.eq(0);
    expect(await scoreOf(false)).to.eq(0);
    expect((await duel.getMatch(0)).round).to.eq(2);
  });

  it("plays a full 5-round match and publishes the final scores", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    // Alice wins rounds 1,3,5 with 10; Bob wins 2,4 with 10 against Alice's 5.
    await playRound(10, 5);
    await playRound(5, 10);
    await playRound(10, 5);
    await playRound(5, 10);
    await playRound(10, 5);

    const m = await duel.getMatch(0);
    expect(m.phase).to.eq(2); // Finished

    // Budgets: Alice paid 10*3=30 -> 70; Bob paid 10*2=20 -> 80.
    expect(await budgetOf(true)).to.eq(70);
    expect(await budgetOf(false)).to.eq(80);

    // Final scores are publicly decryptable by anyone.
    const pubA = await fhevm.publicDecryptEuint(FhevmType.euint16, await duel.getScore(0, true));
    const pubB = await fhevm.publicDecryptEuint(FhevmType.euint16, await duel.getScore(0, false));
    expect(pubA).to.be.gte(48).and.lte(141); // 3 prizes of 16..47
    expect(pubB).to.be.gte(32).and.lte(94); // 2 prizes of 16..47
  });

  it("AFK timeout: sole bidder wins the round after the deadline, late bids revert", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    const a = await encBid(signers.alice, 30);
    await (await duel.connect(signers.alice).bid(0, a.handles[0], a.inputProof)).wait();

    // Too early to claim.
    await expect(duel.connect(signers.alice).claimTimeout(0)).to.be.revertedWith("round not expired");

    await mine(101); // pass the 100-block deadline

    // Bob's late bid is rejected.
    const b = await encBid(signers.bob, 50);
    await expect(duel.connect(signers.bob).bid(0, b.handles[0], b.inputProof)).to.be.revertedWith("round expired");

    await (await duel.connect(signers.alice).claimTimeout(0)).wait();

    expect(await budgetOf(true)).to.eq(70); // paid her 30
    expect(await budgetOf(false)).to.eq(100);
    expect(await scoreOf(true)).to.be.gte(16).and.lte(47); // won the prize
    expect(await scoreOf(false)).to.eq(0);
    const m = await duel.getMatch(0);
    expect(m.round).to.eq(2);
    expect(m.lastRoundVoid).to.eq(false);
  });

  it("AFK timeout with no bids: round is void, nobody pays", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    await mine(101);
    await (await duel.connect(signers.bob).claimTimeout(0)).wait();

    expect(await budgetOf(true)).to.eq(100);
    expect(await budgetOf(false)).to.eq(100);
    expect(await scoreOf(true)).to.eq(0);
    expect(await scoreOf(false)).to.eq(0);
    const m = await duel.getMatch(0);
    expect(m.round).to.eq(2);
    expect(m.lastRoundVoid).to.eq(true);
  });

  it("peek reveals one bit (prize >= 32) to the peeking player only, once per match", async function () {
    await (await duel.connect(signers.alice).createMatch()).wait();
    await (await duel.connect(signers.bob).joinMatch(0)).wait();

    await (await duel.connect(signers.alice).peek(0)).wait();
    const hint = await fhevm.userDecryptEbool(await duel.getPeekHint(0, true), duelAddress, signers.alice);

    // Second peek in the same match reverts; Bob's peek is independent.
    await expect(duel.connect(signers.alice).peek(0)).to.be.revertedWith("peek already used");
    await (await duel.connect(signers.bob).peek(0)).wait();
    expect((await duel.getMatch(0)).peekUsedA).to.eq(true);
    expect((await duel.getMatch(0)).peekUsedB).to.eq(true);

    // Resolve the round and check the hint against the revealed prize.
    await playRound(30, 20);
    const { prize } = await duel.getLastResult(0);
    const clearPrize = await fhevm.publicDecryptEuint(FhevmType.euint16, prize);
    expect(hint).to.eq(clearPrize >= 32);
  });
});
