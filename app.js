// BlindBidDuel frontend — Zama Season 5 (Confidential Gaming)
// On-chain mode: ethers v6 + Zama relayer SDK (FHE encryption / decryption in browser).
// Fallback: local simulation with identical rules if the relayer cannot initialise.

const CONTRACT = "0x0ca0b8bC1ae8Be4cD64e7c8009aC031E5C57709E";
const CHAIN_ID = 11155111; // Ethereum Sepolia
const RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
// relayer-sdk 0.4.5: matches @fhevm/solidity 0.11.x deployment on Sepolia
// (ACL 0xf0Ffdc93…, gatewayChainId 10901, relayer https://relayer.testnet.zama.org/v2).
// The old 0.2.0 pointed at the dead relayer.testnet.zama.cloud and stale addresses.
const RELAYER_ESM = "https://cdn.jsdelivr.net/npm/@zama-fhe/relayer-sdk@0.4.5/+esm";
const TFHE_WASM = "https://cdn.jsdelivr.net/npm/@zama-fhe/relayer-sdk@0.4.5/lib/tfhe_bg.wasm";
const KMS_WASM = "https://cdn.jsdelivr.net/npm/@zama-fhe/relayer-sdk@0.4.5/lib/kms_lib_bg.wasm";

const ABI = [
  "function createMatch() returns (uint256)",
  "function joinMatch(uint256 matchId)",
  "function bid(uint256 matchId, bytes32 inputBid, bytes inputProof)",
  "function peek(uint256 matchId)",
  "function resolveRound(uint256 matchId)",
  "function claimTimeout(uint256 matchId)",
  "function getMatch(uint256 matchId) view returns (address playerA, address playerB, uint8 phase, uint8 round, bool hasBidA, bool hasBidB, uint256 roundDeadlineBlock, bool peekUsedA, bool peekUsedB, bool lastRoundVoid)",
  "function getBudget(uint256 matchId, bool isA) view returns (bytes32)",
  "function getScore(uint256 matchId, bool isA) view returns (bytes32)",
  "function getLastResult(uint256 matchId) view returns (bytes32 aWon, bytes32 prize)",
  "function getPeekHint(uint256 matchId, bool isA) view returns (bytes32)",
  "function nextMatchId() view returns (uint256)",
  "event MatchCreated(uint256 indexed matchId, address indexed playerA)",
  "event MatchJoined(uint256 indexed matchId, address indexed playerB)",
  "event RoundStarted(uint256 indexed matchId, uint8 round, uint256 deadlineBlock)",
  "event BidPlaced(uint256 indexed matchId, uint8 round, address indexed player)",
  "event PeekUsed(uint256 indexed matchId, uint8 round, address indexed player)",
  "event RoundResolved(uint256 indexed matchId, uint8 round)",
  "event RoundTimeoutClaimed(uint256 indexed matchId, uint8 round, address winner)",
  "event MatchFinished(uint256 indexed matchId)",
];

const $ = (id) => document.getElementById(id);
const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "—");
const PHASES = ["Waiting for opponent", "Bidding", "Finished"];

let provider = null;      // ethers BrowserProvider (wallet) or JsonRpcProvider (read-only)
let signer = null;
let account = null;
let contract = null;      // signer-bound when connected, read-only otherwise
let fhe = null;           // relayer SDK instance
let fheReady = false;
let matchId = null;
let isA = null;           // true if connected account is playerA
let lastState = null;
let knownMyScore = null;  // last user-decrypted own score (for win detection)
let bot = null;           // { wallet, contract } in demo-vs-bot mode
let botBusy = false;
let refreshTimer = null;

function setStatus(msg, kind = "") {
  const bar = $("statusBar");
  bar.textContent = msg;
  bar.className = "status" + (kind ? " " + kind : "");
}
function errText(e) {
  if (!e) return "unknown error";
  const name = e.name && e.name !== "Error" ? e.name + ": " : "";
  const msg = e.shortMessage || e.reason || e.message || String(e);
  const cause = e.cause ? " (cause: " + errText(e.cause) + ")" : "";
  // Out-of-gas heuristic: a reverted receipt that burned the whole gas limit
  // almost always means the limit was too low (FHE gas varies block to block).
  let oog = "";
  const rc = e.receipt || (e.info && e.info.receipt);
  if (rc && rc.status === 0 && rc.gasUsed != null) {
    const used = BigInt(rc.gasUsed);
    const limit = e.transaction && e.transaction.gasLimit != null ? BigInt(e.transaction.gasLimit) : null;
    if (limit !== null && used >= limit) {
      oog = " — this looks like an out-of-gas revert (gas used = gas limit " + used.toString() +
        "); FHE gas varies per block, so just retry: the app now sends with a 1.5× gas buffer.";
    }
  }
  return name + msg + cause + oog;
}

// FHE operations cost variable gas from block to block (coprocessor work is
// priced per execution path and depends on state + caller), so ethers' point
// estimate can undershoot and the tx dies out-of-gas (observed live: bot
// joinMatch gasLimit == gasUsed 1,057,484 while a fresh estimate was
// 1,275,041). Every FHE call therefore:
//   1. estimates gas immediately before sending, from the actual sender,
//      with the exact encrypted input + proof that will be sent;
//   2. sends gasLimit = max(ceil(estimate × 1.5), floor[method]), capped at
//      the EIP-7825 per-tx limit of 16,777,216;
//   3. floors are ≈1.3× the highest gasUsed observed per function in real
//      Sepolia runs (see GAS_FLOOR notes; unused gas is refunded);
//   4. if estimation REVERTS, the revert reason is shown and nothing is
//      sent — a fallback limit is used only for RPC/network errors.
const GAS_CAP = 16777216n; // EIP-7825
// Floors from a real Sepolia E2E run on 2026-12-07 (match #2, contract
// 0x0ca0…709E): createMatch gasUsed 888,542 (earlier max 986,458),
// joinMatch 1,263,839 (fresh estimate seen 1,275,041), bid 747,105 /
// 649,327, peek 453,661, resolveRound 2,020,854, claimTimeout 1,240,513
// (round-2 AFK claim, tx 0x576d0ff5…). Floor = ≥1.3× the highest observed
// gasUsed, rounded up.
const GAS_FLOOR = {
  createMatch: 1400000n,   // 1.3×986,458 = 1,282,395
  joinMatch: 1800000n,     // 1.3×1,275,041 = 1,657,553
  bid: 1200000n,           // 1.3×747,105 = 971,237
  peek: 800000n,           // 1.3×453,661 = 589,759
  resolveRound: 2800000n,  // 1.3×2,020,854 = 2,627,110
  claimTimeout: 1800000n,  // 1.3×1,240,513 = 1,612,667
};
function isNetworkError(e) {
  if (!e) return false;
  if (["TIMEOUT", "NETWORK_ERROR", "SERVER_ERROR"].includes(e.code)) return true;
  const m = (e.message || "") + " " + (e.shortMessage || "");
  return /fetch failed|network|timeout|timed out|ECONN|socket|502|503|504/i.test(m) &&
    !/execution reverted|CALL_EXCEPTION/i.test(m + " " + (e.code || ""));
}
function revertReason(contractObj, e) {
  let reason = e.reason || e.shortMessage || e.message || "execution reverted";
  const data = e.data || (e.info && e.info.error && e.info.error.data);
  if (data && contractObj.interface) {
    try {
      const parsed = contractObj.interface.parseError(data);
      if (parsed) reason = parsed.name + (parsed.args && parsed.args.length ? "(" + parsed.args.join(", ") + ")" : "");
    } catch (_) {}
  }
  return reason;
}
async function sendFhe(contractObj, method, args) {
  const floor = GAS_FLOOR[method] || 2500000n;
  let gasLimit;
  try {
    const est = await contractObj[method].estimateGas(...args);
    const buffered = (est * 3n + 1n) / 2n; // ceil(est × 1.5)
    gasLimit = buffered > floor ? buffered : floor;
  } catch (e) {
    if (isNetworkError(e)) {
      gasLimit = floor; // RPC/network hiccup: floor is safe to send with
    } else {
      // Estimation reverted: the real call would revert too. Surface the
      // reason and send nothing.
      throw new Error(method + " would revert: " + revertReason(contractObj, e) +
        " — nothing was sent. Check the match state and try the right action.");
    }
  }
  if (gasLimit > GAS_CAP) gasLimit = GAS_CAP;
  setTxPending(true);
  try {
    return await contractObj[method](...args, { gasLimit });
  } catch (e) {
    setTxPending(false);
    throw e;
  }
}

// ---------- tx lifecycle hardening ----------
// One tx at a time: action buttons lock while a tx is pending so a double
// tap can never fire a duplicate bid/join. Tx states are reported distinctly
// (submitted → confirmed / reverted / timeout), state is re-read from chain
// after every confirmation, and reverts are classified from the receipt:
// gasUsed == gasLimit means out-of-gas (a retry with the buffer can help),
// gasUsed < gasLimit means the contract itself reverted (more gas cannot
// help, so no gas-retry is suggested).
let txPending = false;
const ACTION_BTNS = ["createBtn", "joinBtn", "botBtn", "bidBtn", "peekBtn", "resolveBtn", "timeoutBtn", "decryptMineBtn", "loadBtn"];
function setTxPending(on) {
  txPending = on;
  for (const id of ACTION_BTNS) { const el = $(id); if (el && on) el.disabled = true; }
  if (!on) {
    enableLobby();
    if (matchId !== null) refresh(); // re-read state; refresh() re-enables per state
  }
}
const TX_WAIT_MS = 180000;
async function waitTx(tx, label) {
  const hash = tx.hash || "";
  setStatus(label + " submitted" + (hash ? " (tx " + hash.slice(0, 10) + "…)" : "") + " — waiting for confirmation…");
  try {
    const rc = await tx.wait(1, TX_WAIT_MS);
    if (rc && rc.status === 0) throw classifyRevert(tx, rc, label);
    setStatus(label + " confirmed on-chain" + (rc ? " (block " + rc.blockNumber + ")" : "") + ".", "ok");
    return rc;
  } catch (e) {
    if (e && e.bbdClassified) throw e;
    const rc = (e && (e.receipt || (e.info && e.info.receipt))) || null;
    if (rc && rc.status === 0) throw classifyRevert(tx, rc, label);
    if (e && (e.code === "TIMEOUT" || /timeout/i.test(e.message || ""))) {
      const err = new Error(label + " timed out waiting for confirmation — the tx may still land. " +
        "Check it on Etherscan" + (hash ? " (" + hash.slice(0, 10) + "…)" : "") +
        ", then reload this page: the match state is re-read from chain.");
      err.bbdClassified = true;
      throw err;
    }
    throw e;
  } finally {
    setTxPending(false);
  }
}
function classifyRevert(tx, rc, label) {
  const used = rc.gasUsed != null ? BigInt(rc.gasUsed) : null;
  const limit = tx.gasLimit != null ? BigInt(tx.gasLimit) : null;
  let err;
  if (used !== null && limit !== null && used >= limit) {
    err = new Error(label + " reverted out-of-gas (gas used = gas limit " + used.toString() +
      "). FHE gas varies per block — retrying is safe, the app sends with a 1.5× buffer.");
  } else {
    err = new Error(label + " was reverted by the contract" +
      (used !== null ? " (gas used " + used.toString() + (limit !== null ? " of " + limit.toString() : "") + ")" : "") +
      " — this is a contract rule, not a gas problem, so retrying with more gas would not help. " +
      "The match state below is re-read from chain; check the phase/round and act accordingly.");
  }
  err.bbdClassified = true;
  return err;
}
function fheDiag(stage) {
  return "stage=" + stage +
    ", crossOriginIsolated=" + String(window.crossOriginIsolated) +
    ", SharedArrayBuffer=" + (typeof SharedArrayBuffer) +
    ", serviceWorker=" + ("serviceWorker" in navigator);
}

// ---------- FHE relayer ----------
let fheInitError = null;   // { stage, error } when init fails
let fhePromise = null;     // in-flight / settled init promise
async function initFhe() {
  let stage = "import-sdk";
  try {
    const sdk = await import(RELAYER_ESM);
    stage = "initSDK";
    // thread: 0 forces single-threaded WASM. The SDK is loaded cross-origin
    // from a CDN, and browsers refuse to spawn Workers from cross-origin
    // scripts, so the SDK's thread pool would throw a SecurityError here.
    // Shared WASM memory still requires cross-origin isolation, which
    // coi-serviceworker provides on GitHub Pages.
    await sdk.initSDK({ tfheParams: TFHE_WASM, kmsParams: KMS_WASM, thread: 0 });
    stage = "createInstance";
    // Read-only RPC for instance creation: avoids wallet chain-switch races.
    fhe = await sdk.createInstance({ ...sdk.SepoliaConfig, network: RPC_URL });
    fheReady = true;
    fheInitError = null;
    return sdk;
  } catch (e) {
    fheReady = false;
    fheInitError = { stage, error: e };
    console.error("FHE relayer init failed at stage '" + stage + "':", e);
    throw e;
  }
}
function startFheInit() {
  if (fheInitError) fhePromise = null; // allow retry after a failed attempt (e.g. relayer briefly down)
  if (!fhePromise) {
    fhePromise = initFhe().then(
      () => setStatus("Ready. FHE relayer initialised — connect your wallet (Sepolia) to play on-chain.", "ok"),
      (e) => {
        setStatus("FHE relayer failed to initialise at " + fheInitError.stage + ": " + errText(e) +
          " [" + fheDiag(fheInitError.stage) + "]. On-chain bids unavailable in this browser — offline simulation enabled below.", "err");
        showSim();
      }
    );
  }
  return fhePromise;
}

async function encryptBid(value, userAddress) {
  const input = fhe.createEncryptedInput(CONTRACT, userAddress);
  input.add16(value);
  const enc = await input.encrypt();
  return { handle: enc.handles[0], proof: enc.inputProof };
}

async function userDecrypt(handles, userAddress, signFn) {
  // handles: array of bytes32 hex strings belonging to userAddress
  const { publicKey, privateKey } = fhe.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const days = 1;
  const eip712 = fhe.createEIP712(publicKey, [CONTRACT], start, days);
  const types = { ...eip712.types };
  delete types.EIP712Domain;
  const signature = await signFn(eip712.domain, types, eip712.message);
  const pairs = handles.map((h) => ({ handle: h, contractAddress: CONTRACT }));
  const res = await fhe.userDecrypt(pairs, privateKey, publicKey, signature, [CONTRACT], userAddress, start, days);
  return res; // record handle -> clear value
}

// Decryption goes through the relayer and can take a few seconds; show an
// explicit decrypting state, time out after 60s, and retry once before
// giving up (the on-chain result is safe either way — a page refresh
// re-reads and re-decrypts it).
async function decryptWithRetry(label, fn) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    setStatus("Decrypting " + label + " via the FHE relayer…" + (attempt > 1 ? " (retry " + attempt + "/2)" : ""));
    try {
      return await Promise.race([
        fn(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("decrypt timeout after 60s")), 60000)),
      ]);
    } catch (e) {
      lastErr = e;
      if (attempt < 2) setStatus("Decrypting " + label + " is slow (" + errText(e) + ") — retrying once…");
    }
  }
  throw new Error("Could not decrypt " + label + " after 2 attempts: " + errText(lastErr) +
    ". The on-chain result is safe — refresh the page to re-read and re-decrypt it.");
}

async function publicDecrypt(handles) {
  const res = await fhe.publicDecrypt(handles);
  // SDK 0.4.x returns { clearValues, abiEncodedClearValues, decryptionProof };
  // 0.2.0 returned the clear-values record directly.
  return res.clearValues ?? res;
}

// ClearValues keys are 0x-hex handles; look up case-insensitively so a
// checksummed/lowercase mismatch between ethers and the SDK cannot miss.
function clearVal(res, handle) {
  if (!res || !handle) return undefined;
  if (res[handle] !== undefined) return res[handle];
  const lower = String(handle).toLowerCase();
  for (const k of Object.keys(res)) if (k.toLowerCase() === lower) return res[k];
  return undefined;
}

// ---------- wallet / contract ----------
async function connect() {
  if (!window.ethereum) {
    setStatus("No injected wallet found. Install MetaMask (or open the offline simulation below).", "err");
    showSim();
    return;
  }
  provider = new ethers.BrowserProvider(window.ethereum);
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) {
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    } catch (e) {
      setStatus("Please switch your wallet to Ethereum Sepolia, then reconnect.", "err");
      return;
    }
    provider = new ethers.BrowserProvider(window.ethereum);
  }
  signer = await provider.getSigner();
  account = await signer.getAddress();
  contract = new ethers.Contract(CONTRACT, ABI, signer);
  $("accountLabel").textContent = short(account);
  $("connectBtn").textContent = "Connected";
  setStatus("Wallet connected: " + account + " — initialising FHE relayer…");
  await startFheInit();
  if (fheReady) {
    setStatus("Ready. FHE relayer initialised — bids will be encrypted in your browser.", "ok");
  }
  enableLobby();
  const q = new URLSearchParams(location.search).get("match") || localStorage.getItem("bbd-match");
  if (q !== null && q !== "") { $("joinId").value = q; await loadMatch(BigInt(q)); }
  refreshChainInfo();
}

function enableLobby() {
  $("createBtn").disabled = !fheReady;
  $("joinBtn").disabled = !fheReady;
  $("botBtn").disabled = !fheReady;
}

async function refreshChainInfo() {
  try {
    const ro = new ethers.Contract(CONTRACT, ABI, new ethers.JsonRpcProvider(RPC_URL));
    const n = await ro.nextMatchId();
    $("nextIdInfo").textContent = "matches created so far: " + n.toString();
  } catch (_) { /* read-only info is best-effort */ }
}

// ---------- match actions ----------
async function createMatch() {
  if (txPending) return;
  try {
    setStatus("Creating match…");
    const tx = await sendFhe(contract, "createMatch", []);
    const rc = await waitTx(tx, "Create match");
    for (const log of rc.logs) {
      try {
        const p = contract.interface.parseLog(log);
        if (p && p.name === "MatchCreated") { matchId = p.args.matchId; break; }
      } catch (_) {}
    }
    if (matchId === null) matchId = (await contract.nextMatchId()) - 1n;
    setStatus("Match #" + matchId + " created. Share the link so your opponent can join.", "ok");
    showShare();
    await loadMatch(matchId);
  } catch (e) { setStatus("Create failed: " + errText(e), "err"); }
}

async function joinMatch() {
  if (txPending) return;
  const id = $("joinId").value;
  if (id === "") { setStatus("Enter a match ID first.", "err"); return; }
  try {
    setStatus("Joining match #" + id + "…");
    const tx = await sendFhe(contract, "joinMatch", [BigInt(id)]);
    await waitTx(tx, "Join match");
    setStatus("Joined match #" + id + ". Round 1 prize has been drawn (encrypted). Place your bid!", "ok");
    await loadMatch(BigInt(id));
  } catch (e) { setStatus("Join failed: " + errText(e), "err"); }
}

async function loadMatch(id) {
  matchId = BigInt(id);
  // Recovery: keep the active match in the URL + localStorage so a browser
  // refresh (or a timeout above) lands back on the same match, with state
  // re-read from chain by refresh().
  try {
    localStorage.setItem("bbd-match", matchId.toString());
    history.replaceState(null, "", location.pathname + "?match=" + matchId.toString());
  } catch (_) {}
  $("game").classList.remove("hidden");
  $("matchTitle").textContent = "#" + matchId.toString();
  knownMyScore = null;
  botFundAttemptedFor = null; // one bot refuel prompt per explicit load
  await refresh();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(refresh, 8000);
}

function showShare() {
  const url = location.origin + location.pathname + "?match=" + matchId.toString();
  $("shareText").textContent = url;
  $("shareBox").classList.remove("hidden");
}

async function placeBid() {
  if (txPending) return;
  const v = Math.max(0, Math.min(100, parseInt($("bidInput").value || "0", 10)));
  try {
    setStatus("Encrypting your bid of " + v + " chips locally…");
    const { handle, proof } = await encryptBid(v, account);
    setStatus("Sending encrypted bid…");
    const tx = await sendFhe(contract, "bid", [matchId, handle, proof]);
    await waitTx(tx, "Bid");
    setStatus("Bid sealed on-chain. Nobody — not even the contract — can see the amount.", "ok");
    await refresh();
    maybeBotTurn();
  } catch (e) { setStatus("Bid failed: " + errText(e), "err"); }
}

async function doPeek() {
  if (txPending) return;
  try {
    setStatus("Peeking (one encrypted bit only)…");
    const tx = await sendFhe(contract, "peek", [matchId]);
    await waitTx(tx, "Peek");
    const handle = await contract.getPeekHint(matchId, isA);
    const res = await decryptWithRetry("your peek bit", () => userDecrypt([handle], account, (d, t, m) => signer.signTypedData(d, t, m)));
    const bit = clearVal(res, handle);
    $("peekResult").classList.remove("hidden");
    $("peekResult").innerHTML = bit
      ? "👁 Peek: this round’s prize is <b>≥ 32</b> — a big one. Bid accordingly."
      : "👁 Peek: this round’s prize is <b>&lt; 32</b> — a small one. Maybe save your chips.";
    setStatus("Peek decrypted. Only you can see that bit; the prize value itself stays secret.", "ok");
    await refresh();
  } catch (e) { setStatus("Peek failed: " + errText(e), "err"); }
}

async function resolveRound() {
  if (txPending) return;
  try {
    setStatus("Resolving round (comparing ciphertexts on-chain)…");
    const tx = await sendFhe(contract, "resolveRound", [matchId]);
    await waitTx(tx, "Resolve round");
    await refresh(true);
  } catch (e) { setStatus("Resolve failed: " + errText(e), "err"); }
}

async function claimTimeout() {
  if (txPending) return;
  try {
    setStatus("Claiming AFK timeout…");
    const tx = await sendFhe(contract, "claimTimeout", [matchId]);
    await waitTx(tx, "Timeout claim");
    await refresh(true);
  } catch (e) { setStatus("Timeout claim failed: " + errText(e), "err"); }
}

async function decryptMine() {
  if (!fheReady || isA === null) return;
  try {
    setStatus("Decrypting your budget & score (EIP-712 signature)…");
    const [bH, sH] = await Promise.all([contract.getBudget(matchId, isA), contract.getScore(matchId, isA)]);
    const res = await userDecrypt([bH, sH], account, (d, t, m) => signer.signTypedData(d, t, m));
    $("myBudget").textContent = String(clearVal(res, bH)) + " chips";
    $("myScore").textContent = String(clearVal(res, sH)) + " pts";
    knownMyScore = Number(clearVal(res, sH));
    setStatus("Only you can decrypt these — your opponent sees ciphertext handles.", "ok");
  } catch (e) { setStatus("Decrypt failed: " + errText(e), "err"); }
}

// ---------- refresh / rendering ----------
async function refresh(afterResolve = false) {
  if (matchId === null || !contract) return;
  try {
    const m = await contract.getMatch(matchId);
    const block = await provider.getBlockNumber();
    lastState = m;
    const phase = Number(m.phase), round = Number(m.round);
    const me = account ? account.toLowerCase() : "";
    isA = me && m.playerA.toLowerCase() === me ? true : me && m.playerB.toLowerCase() === me ? false : null;

    $("roundLabel").textContent = phase === 0 ? "–" : String(round);
    $("phaseLabel").textContent = PHASES[phase] + (phase === 1 ? " — prize drawn (encrypted), bids open" : "");
    const remaining = Number(m.roundDeadlineBlock) - block;
    $("deadlineLabel").textContent = phase === 1
      ? (remaining > 0 ? "Round deadline: block " + m.roundDeadlineBlock.toString() + " (" + remaining + " blocks left)" : "Round deadline passed — timeout can be claimed.")
      : "";
    $("addrA").textContent = m.playerA;
    $("addrB").textContent = m.playerB === ethers.ZeroAddress ? "waiting…" : m.playerB;
    $("youA").classList.toggle("hidden", isA !== true);
    $("youB").classList.toggle("hidden", isA !== false);
    $("playerABox").classList.toggle("me", isA === true);
    $("playerBBox").classList.toggle("me", isA === false);
    $("bidStateA").textContent = m.hasBidA ? "🔒 bid sealed" : "no bid yet";
    $("bidStateA").className = "pstate" + (m.hasBidA ? " done" : "");
    $("bidStateB").textContent = m.hasBidB ? "🔒 bid sealed" : "no bid yet";
    $("bidStateB").className = "pstate" + (m.hasBidB ? " done" : "");
    $("peekStateA").textContent = m.peekUsedA ? "👁 peek used" : "";
    $("peekStateB").textContent = m.peekUsedB ? "👁 peek used" : "";

    const myTurn = isA !== null && phase === 1 && remaining > 0 && !(isA ? m.hasBidA : m.hasBidB);
    $("bidBtn").disabled = !(fheReady && myTurn);
    $("peekBtn").disabled = !(fheReady && isA !== null && phase === 1 && remaining > 0 && !(isA ? m.peekUsedA : m.peekUsedB));
    $("resolveBtn").disabled = !(phase === 1 && m.hasBidA && m.hasBidB);
    $("timeoutBtn").disabled = !(phase === 1 && remaining <= 0 && !(m.hasBidA && m.hasBidB));
    $("decryptMineBtn").disabled = !(fheReady && isA !== null);

    if (afterResolve || phase === 2) await showLastResult(m);
    if (phase === 2) await showFinal(m);
    await renderHistory();
    maybeReviveBot(); // rebuild the bot after reloads / match loads
    maybeBotTurn();
  } catch (e) {
    setStatus("Refresh failed: " + errText(e), "err");
  }
}

async function showLastResult(m) {
  if (!fheReady) return;
  try {
    const [aWonH, prizeH] = await contract.getLastResult(matchId);
    if (prizeH === ethers.ZeroHash) return;
    const res = await decryptWithRetry("the round result", () => publicDecrypt([aWonH, prizeH]));
    const prize = Number(clearVal(res, prizeH));
    const aWon = Boolean(clearVal(res, aWonH));
    let text;
    if (m.lastRoundVoid) {
      text = "Last round: <b>void</b> (timeout with no bids) — prize of " + prize + " discarded, nobody paid.";
    } else if (isA !== null && knownMyScore !== null) {
      // Own score delta tells me whether I won; bids themselves stay secret.
      const sH = await contract.getScore(matchId, isA);
      const sRes = await userDecrypt([sH], account, (d, t, msg) => signer.signTypedData(d, t, msg));
      const now = Number(clearVal(sRes, sH));
      const iWon = now > knownMyScore;
      knownMyScore = now;
      $("myScore").textContent = now + " pts";
      text = "Last round prize: <b>" + prize + "</b> — " + (iWon ? "🏆 you won it (and paid your bid)." : "you did not win it (opponent won, or a tie — the bids stay secret).");
    } else {
      text = "Last round prize: <b>" + prize + "</b> — won by <b>Player " + (aWon ? "A" : "B (or tie)") + "</b>. Bid amounts remain secret.";
    }
    const el = $("lastResult");
    el.innerHTML = text;
    el.classList.remove("hidden");
  } catch (e) {
    // Handles may simply not be published yet; but a hard decrypt failure
    // after retries deserves a visible status.
    if (e && /Could not decrypt/.test(e.message || "")) setStatus(errText(e), "err");
  }
}

async function showFinal(m) {
  if (!fheReady) return;
  try {
    const [sAH, sBH] = await Promise.all([contract.getScore(matchId, true), contract.getScore(matchId, false)]);
    const res = await decryptWithRetry("the final scores", () => publicDecrypt([sAH, sBH]));
    const sa = Number(clearVal(res, sAH)), sb = Number(clearVal(res, sBH));
    const winner = sa === sb ? "Draw!" : "🏆 Player " + (sa > sb ? "A" : "B") + " wins the duel!";
    const el = $("finalResult");
    el.innerHTML = "Final scores (now public): A <b>" + sa + "</b> — B <b>" + sb + "</b>. " + winner;
    el.classList.remove("hidden");
    setStatus("Match finished. Final scores are publicly decryptable — anyone can verify the result.", "ok");
  } catch (e) {
    if (e && /Could not decrypt/.test(e.message || "")) setStatus(errText(e), "err");
  }
}

async function renderHistory() {
  try {
    const names = ["RoundResolved", "RoundTimeoutClaimed", "PeekUsed", "MatchFinished"];
    const items = [];
    for (const n of names) {
      const evs = await contract.queryFilter(contract.filters[n](matchId), 0, "latest");
      for (const ev of evs) items.push({ n, ev });
    }
    items.sort((x, y) => x.ev.blockNumber - y.ev.blockNumber);
    $("history").innerHTML = items.map(({ n, ev }) => {
      if (n === "RoundResolved") return "<li>Round <b>" + ev.args.round + "</b> resolved — prize & winner published, bids stay secret.</li>";
      if (n === "RoundTimeoutClaimed") return "<li>Round <b>" + ev.args.round + "</b> timeout claimed — winner: " + (ev.args.winner === ethers.ZeroAddress ? "none (void)" : short(ev.args.winner)) + ".</li>";
      if (n === "PeekUsed") return "<li><b>" + short(ev.args.player) + "</b> used Peek in round " + ev.args.round + " (one bit only).</li>";
      return "<li>Match finished — scores made public.</li>";
    }).join("") || "<li>No public events yet.</li>";
  } catch (_) {}
}

// ---------- demo vs bot (real on-chain, second wallet) ----------
// Bot mutex: bot txs run strictly one at a time on this chain, each awaited
// to its receipt before the next starts (no nonce races, no overlapping
// FHE sends). Bot encrypted inputs are always created for bot.address —
// the input proof binds (contract, sender), so a user-address proof would
// revert on-chain.
let botChain = Promise.resolve();
function botQueue(fn) {
  const run = () => fn();
  botChain = botChain.then(run, run);
  return botChain;
}
async function startBotDemo() {
  if (txPending) return;
  try {
    setStatus("Preparing bot wallet…");
    let pk = localStorage.getItem("bbd-bot-pk");
    if (!pk) { pk = ethers.Wallet.createRandom().privateKey; localStorage.setItem("bbd-bot-pk", pk); }
    const rpc = new ethers.JsonRpcProvider(RPC_URL);
    const botWallet = new ethers.Wallet(pk, rpc);
    const bal = await rpc.getBalance(botWallet.address);
    if (bal < ethers.parseEther("0.02")) {
      // Bot sends FHE txs with a 1.5× gas buffer; the balance must cover
      // gasLimit × gasPrice up front, so fund generously (test ETH, refunded
      // unused gas returns to the bot wallet anyway).
      setStatus("Funding bot wallet with 0.03 test ETH…");
      setTxPending(true);
      const fund = await signer.sendTransaction({ to: botWallet.address, value: ethers.parseEther("0.03") });
      await waitTx(fund, "Bot funding");
    }
    bot = { wallet: botWallet, contract: new ethers.Contract(CONTRACT, ABI, botWallet), address: botWallet.address };
    setStatus("Bot ready (" + short(bot.address) + "). Creating your match…");
    await createMatch();
    setStatus("Bot joining match #" + matchId + "…");
    await botQueue(async () => {
      const tx = await sendFhe(bot.contract, "joinMatch", [matchId]);
      await waitTx(tx, "Bot join");
    });
    setStatus("Demo match live! Place your bid — the bot will answer with its own encrypted bid.", "ok");
    await refresh();
  } catch (e) { setStatus("Bot demo failed: " + errText(e), "err"); }
}

function botBidAmount(round, botBudgetHint) {
  // Simple strategy: mid bids early, bigger later; occasional bluff lowball.
  const r = Math.random();
  if (r < 0.15) return 1 + Math.floor(Math.random() * 5);          // bluff lowball
  if (round >= 4) return 25 + Math.floor(Math.random() * 35);       // late pressure
  return 8 + Math.floor(Math.random() * 28);                        // standard
}

// ---------- bot revival after reload / match load ----------
// The bot object used to exist only when startBotDemo() ran in this page
// session, so reloading the page (or opening ?match=ID) left a bot match
// with a passive opponent: rounds could only end via the ~20-minute AFK
// timeout. Revival: when the loaded match's playerB is this browser's
// stored bot wallet and the match is not Finished, rebuild the bot from
// the stored key and resume normal bot play. Human-vs-human and spectator
// matches (playerB is not the local bot) never get a bot.
let botFundAttemptedFor = null; // matchId string: one refuel prompt per load
let localBotAddrCache;          // undefined = unknown, null = no stored bot
function localBotAddress() {
  if (localBotAddrCache !== undefined) return localBotAddrCache;
  try {
    const pk = localStorage.getItem("bbd-bot-pk");
    localBotAddrCache = pk ? new ethers.Wallet(pk).address : null;
  } catch (_) { localBotAddrCache = null; }
  return localBotAddrCache;
}
function isLocalBotMatch(m, botAddress) {
  return !!botAddress && !!m && Number(m.phase) !== 2 &&
    !!m.playerB && m.playerB.toLowerCase() === botAddress.toLowerCase();
}
async function fundBotIfNeeded() {
  if (!bot || botFundAttemptedFor === String(matchId)) return;
  const bal = await bot.wallet.provider.getBalance(bot.address);
  if (bal >= ethers.parseEther("0.01")) { bot.lowBalance = false; return; }
  bot.lowBalance = true;
  if (!signer) {
    setStatus("Bot opponent restored, but its wallet is low on Sepolia ETH — connect your wallet so it can be refuelled and keep bidding.", "err");
    return;
  }
  botFundAttemptedFor = String(matchId);
  setStatus("Bot wallet is low on test ETH — funding it with 0.03 Sepolia ETH so it can keep bidding…");
  setTxPending(true);
  const fund = await signer.sendTransaction({ to: bot.address, value: ethers.parseEther("0.03") });
  await waitTx(fund, "Bot funding");
  bot.lowBalance = false;
}
let botReviving = false;
async function maybeReviveBot() {
  if (botReviving || matchId === null || !lastState) return;
  if (bot) {
    // Already revived (or started by startBotDemo): only refuel if needed.
    if (bot.lowBalance && signer) {
      botReviving = true;
      try { await fundBotIfNeeded(); maybeBotTurn(); }
      catch (e) { setStatus("Bot refuel failed: " + errText(e), "err"); }
      finally { botReviving = false; }
    }
    return;
  }
  const addr = localBotAddress();
  if (!isLocalBotMatch(lastState, addr)) return;
  botReviving = true;
  try {
    const pk = localStorage.getItem("bbd-bot-pk");
    const rpc = new ethers.JsonRpcProvider(RPC_URL);
    const botWallet = new ethers.Wallet(pk, rpc);
    bot = { wallet: botWallet, contract: new ethers.Contract(CONTRACT, ABI, botWallet), address: botWallet.address };
    setStatus("Bot opponent restored for match #" + matchId + " (" + short(bot.address) + ") — it will keep playing each round.", "ok");
    await fundBotIfNeeded();
    maybeBotTurn();
  } catch (e) {
    setStatus("Bot restore failed: " + errText(e), "err");
  } finally {
    botReviving = false;
  }
}

async function maybeBotTurn() {
  if (!bot || botBusy || bot.lowBalance || !fheReady || matchId === null || !lastState) return;
  const m = lastState;
  if (Number(m.phase) !== 1) return;
  const botIsA = m.playerA.toLowerCase() === bot.address.toLowerCase();
  const botIsB = m.playerB.toLowerCase() === bot.address.toLowerCase();
  if (!botIsA && !botIsB) return; // bot is not a player here (spectator / human match)
  const botHasBid = botIsA ? m.hasBidA : m.hasBidB;
  const bothBid = m.hasBidA && m.hasBidB;
  botBusy = true;
  await botQueue(async () => {
  try {
    let pastDeadline = false;
    try { pastDeadline = BigInt(await provider.getBlockNumber()) > m.roundDeadlineBlock; } catch (_) {}
    if (bothBid) {
      const tx = await sendFhe(bot.contract, "resolveRound", [matchId]);
      await waitTx(tx, "Bot resolve");
      await refresh(true);
    } else if (pastDeadline) {
      // Deadline passed with a missing bid: claim the timeout so the match
      // keeps moving instead of bidding into a closed round.
      const tx = await sendFhe(bot.contract, "claimTimeout", [matchId]);
      await waitTx(tx, "Bot timeout claim");
      await refresh(true);
    } else if (!botHasBid) {
      // Bot peeks once, in round 3, then sizes its bid by the hint.
      let amount = botBidAmount(Number(m.round));
      const botPeekUsed = botIsA ? m.peekUsedA : m.peekUsedB;
      if (Number(m.round) === 3 && !botPeekUsed) {
        const ptx = await sendFhe(bot.contract, "peek", [matchId]);
        await waitTx(ptx, "Bot peek");
        const h = await bot.contract.getPeekHint(matchId, botIsA);
        const res = await decryptWithRetry("the bot peek bit", () => userDecrypt([h], bot.address, (d, t, msg) => bot.wallet.signTypedData(d, t, msg)));
        amount = clearVal(res, h) ? 35 + Math.floor(Math.random() * 25) : 5 + Math.floor(Math.random() * 10);
        setStatus("Bot used its Peek and sized its bid by the one-bit hint.");
      }
      const { handle, proof } = await encryptBid(amount, bot.address);
      const tx = await sendFhe(bot.contract, "bid", [matchId, handle, proof]);
      await waitTx(tx, "Bot bid");
      setStatus("Bot placed its encrypted bid. Your move when ready.");
      await refresh();
    }
  } catch (e) {
    setStatus("Bot step failed: " + errText(e), "err");
  } finally {
    botBusy = false;
  }
  });
}

// ---------- offline simulation fallback ----------
let sim = null;
function showSim() {
  $("simCard").classList.remove("hidden");
  if (fheInitError) {
    $("fheDiag").textContent = "Diagnostics — " + fheDiag(fheInitError.stage) +
      "; error: " + errText(fheInitError.error) +
      ". If crossOriginIsolated is false, reload the page once (the isolation service worker needs one reload); if it stays false, open this page in Chrome or the MetaMask browser instead of an in-app webview.";
  }
}
function simStart() {
  sim = { round: 1, budget: 100, score: 0, botBudget: 100, botScore: 0, peekUsed: false, prize: 16 + Math.floor(Math.random() * 32) };
  $("simArea").classList.remove("hidden");
  $("simHistory").innerHTML = "";
  $("simFinal").classList.add("hidden");
  $("simPeekResult").classList.add("hidden");
  simRender();
}
function simRender() {
  $("simRound").textContent = sim.round;
  $("simBudget").textContent = sim.budget;
  $("simScore").textContent = sim.score;
  $("simBotScore").textContent = sim.botScore;
  $("simPeekBtn").disabled = sim.peekUsed;
}
function simPeek() {
  if (!sim || sim.peekUsed) return;
  sim.peekUsed = true;
  const el = $("simPeekResult");
  el.classList.remove("hidden");
  el.innerHTML = sim.prize >= 32 ? "👁 Peek: prize is <b>≥ 32</b>." : "👁 Peek: prize is <b>&lt; 32</b>.";
  simRender();
}
function simBid() {
  if (!sim) return;
  const v = Math.min(sim.budget, Math.max(0, parseInt($("simInput").value || "0", 10)));
  const botRaw = botBidAmount(sim.round);
  const b = Math.min(sim.botBudget, botRaw);
  let line;
  if (v > b) { sim.budget -= v; sim.score += sim.prize; line = "Round " + sim.round + ": prize <b>" + sim.prize + "</b> — 🏆 you won (bot bid stays secret)."; }
  else if (b > v) { sim.botBudget -= b; sim.botScore += sim.prize; line = "Round " + sim.round + ": prize <b>" + sim.prize + "</b> — bot won it."; }
  else line = "Round " + sim.round + ": prize <b>" + sim.prize + "</b> — tie, nobody pays.";
  $("simHistory").innerHTML += "<li>" + line + "</li>";
  $("simPeekResult").classList.add("hidden");
  if (sim.round >= 5) {
    const el = $("simFinal");
    el.classList.remove("hidden");
    el.innerHTML = "Final: you <b>" + sim.score + "</b> — bot <b>" + sim.botScore + "</b>. " + (sim.score === sim.botScore ? "Draw!" : sim.score > sim.botScore ? "🏆 You win!" : "Bot wins.");
    sim = null;
    return;
  }
  sim.round += 1;
  sim.prize = 16 + Math.floor(Math.random() * 32);
  simRender();
}

// ---------- wiring ----------
function bindSlider(slider, input) {
  slider.addEventListener("input", () => { input.value = slider.value; });
  input.addEventListener("input", () => { slider.value = input.value; });
}
$("connectBtn").addEventListener("click", connect);
$("createBtn").addEventListener("click", createMatch);
$("joinBtn").addEventListener("click", joinMatch);
$("loadBtn").addEventListener("click", () => { const id = $("joinId").value; if (id !== "") loadMatch(BigInt(id)); });
$("botBtn").addEventListener("click", startBotDemo);
$("bidBtn").addEventListener("click", placeBid);
$("peekBtn").addEventListener("click", doPeek);
$("resolveBtn").addEventListener("click", resolveRound);
$("timeoutBtn").addEventListener("click", claimTimeout);
$("decryptMineBtn").addEventListener("click", decryptMine);
$("copyBtn").addEventListener("click", () => navigator.clipboard.writeText($("shareText").textContent));
$("simStartBtn").addEventListener("click", simStart);
$("simBidBtn").addEventListener("click", simBid);
$("simPeekBtn").addEventListener("click", simPeek);
bindSlider($("bidSlider"), $("bidInput"));
bindSlider($("simSlider"), $("simInput"));

$("contractLink").textContent = CONTRACT;
$("contractLink").href = "https://sepolia.etherscan.io/address/" + CONTRACT;
$("etherscanLink").href = "https://sepolia.etherscan.io/address/" + CONTRACT;

// Read-only contract for chain info before wallet connects.
provider = new ethers.JsonRpcProvider(RPC_URL);
contract = new ethers.Contract(CONTRACT, ABI, provider);
setStatus("Initialising FHE relayer…");
startFheInit();
refreshChainInfo();
const q0 = new URLSearchParams(location.search).get("match") || localStorage.getItem("bbd-match");
if (q0 !== null && q0 !== "") { $("joinId").value = q0; loadMatch(BigInt(q0)); }
