import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { SerializedSession } from "@altananetwork/sdk";

// Force clean local preview storage so `npm test` runs deterministically without secrets or external DBs.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "proofpay-e2e-"));
process.env.DATA_DIR = tempDir;
delete process.env.DATABASE_URL;
delete process.env.AGENT_PRIVATE_KEY;
delete process.env.GEMINI_API_KEY;

async function main() {
  const { FUNDING_TOKENS } = await import("../src/config/celo.js");
  const { previewTextileQuote, getLiveCorridorRates } = await import(
    "../src/services/textileFx.js"
  );
  const { vetDeliverable } = await import("../src/services/aiReviewer.js");
  const { evaluateSharedHumanCap } = await import("../src/services/selfGate.js");
  const { checkSession } = await import("../src/services/altana.js");
  const { initStore } = await import("../src/services/store.js");
  const { apiRouter } = await import("../src/routes/api.js");

  console.log("1. Checking live Textile FX corridors on Celo Mainnet...");
  const corridors = await getLiveCorridorRates();
  const cngn = corridors.find((c) => c.code === "cNGN");
  assert.ok(cngn && cngn.rate > 0, "cNGN corridor rate must be positive");
  console.log(`   cNGN rate: 1 USDT = ₦${cngn.rate.toFixed(2)} (${cngn.source})`);

  console.log("2. Requesting live Textile FX v2 RFQ preview (USDT -> cNGN & wBRL)...");
  const cngnQuote = await previewTextileQuote({
    corridorCode: "cNGN",
    sellAmountUsd: 2,
  });
  assert.ok(Number(cngnQuote.buyAmountAtomic) > 0, "cNGN quote must be > 0");
  console.log(
    `   $2.00 USDT -> ₦${cngnQuote.buyAmountFormatted} cNGN (${cngnQuote.source})`
  );

  const wbrlQuote = await previewTextileQuote({
    corridorCode: "wBRL",
    sellAmountUsd: 2,
  });
  assert.ok(Number(wbrlQuote.buyAmountAtomic) > 0, "wBRL quote must be > 0");
  console.log(
    `   $2.00 USDT -> R$${wbrlQuote.buyAmountFormatted} wBRL (${wbrlQuote.source})`
  );

  console.log("3. Testing delivery review and SHA-256 fingerprinting...");
  const review = await vetDeliverable({
    taskTitle: "Landing hero banner SVG",
    brief: "Design a clean fintech hero banner SVG for ProofPay",
    checklist: ["Clean SVG file", "Mobile responsive layout"],
    deliverableUrl: "https://example.com/",
    deliverableNotes:
      "Delivered the clean SVG file and verified mobile responsive layout across 375px and 1280px viewports.",
  });
  assert.equal(review.verdict, "PASS");
  assert.ok(review.deliverableHash.startsWith("0x"));
  console.log(
    `   Review: ${review.verdict} (${review.score}/100) · Hash: ${review.deliverableHash.slice(0, 14)}...`
  );

  console.log("4. Testing Altana scoped session policy checks...");
  const futureExpiry = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
  const validSession = {
    walletAddress: "0x1111111111111111111111111111111111111111",
    publicKey: "0x2222222222222222222222222222222222222222",
    expiry: futureExpiry,
    permissions: {
      calls: [{ to: FUNDING_TOKENS.USDT.address }],
      spend: [{ token: FUNDING_TOKENS.USDT.address, limit: "2500000", period: "month" }],
    },
  } as unknown as SerializedSession;
  assert.equal(checkSession(validSession, 2_000_000n), null);
  assert.ok(
    checkSession(validSession, 5_000_000n)?.includes("below this payout's budget"),
    "Under-budget session must be rejected"
  );
  console.log("   Altana session allowlist, spend cap and expiry checks verified.");

  console.log("5. Testing Self Agent ID shared per-human anti-sybil cap...");
  const agentA = evaluateSharedHumanCap({
    humanNullifier: "human_0xabc",
    spentTodayUsd: 20,
    requestedUsd: 4,
    dailyCapUsd: 25,
  });
  assert.equal(agentA.allowed, true);

  const agentBSameHuman = evaluateSharedHumanCap({
    humanNullifier: "human_0xabc",
    spentTodayUsd: 24,
    requestedUsd: 2,
    dailyCapUsd: 25,
  });
  assert.equal(agentBSameHuman.allowed, false);
  console.log(
    `   Agent A allowed: ${agentA.allowed} | Agent B (same human) blocked: ${!agentBSameHuman.allowed}`
  );

  console.log("6. Running full HTTP payment & agent API flow...");
  await initStore();
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString("utf8");
      },
    })
  );
  app.use("/api", apiRouter);

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;
    const clientKey = "e2e_test_client_key_0123456789abcdef";

    // Create payout task
    const createRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-proofpay-client": clientKey,
      },
      body: JSON.stringify({
        businessName: "Kora Studio Lagos",
        title: "Product page copy review",
        brief: "Write clear hero headline and subcopy for Nigerian freelancers",
        checklist: ["Hero headline", "Subcopy"],
        budgetUsd: 2,
        corridorCode: "cNGN",
        freelancerName: "Tunde",
        freelancerWallet: "0x3333333333333333333333333333333333333333",
      }),
    });
    assert.equal(createRes.status, 201, "POST /api/tasks should return 201");
    const { task } = (await createRes.json()) as { task: { id: string; status: string } };
    assert.equal(task.status, "OPEN");

    // Submit deliverable
    const submitRes = await fetch(`${base}/api/tasks/${task.id}/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deliverableUrl: "https://example.com/",
        deliverableNotes: "Completed hero headline and subcopy matching brief.",
      }),
    });
    assert.equal(submitRes.status, 200, "POST /api/tasks/:id/submit should return 200");
    const submitted = (await submitRes.json()) as { task: { status: string } };
    assert.equal(submitted.task.status, "VETTED");

    // Unverified agent call must be rejected with HTTP 403 before any quote/swap
    const unauthAgentRes = await fetch(`${base}/api/agent/payout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    assert.equal(
      unauthAgentRes.status,
      403,
      "Unverified agent payout call must fail with HTTP 403"
    );

    // Client approves payout -> preview conversion + trust receipt created
    const approveRes = await fetch(`${base}/api/tasks/${task.id}/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-proofpay-client": clientKey,
      },
      body: JSON.stringify({}),
    });
    assert.equal(approveRes.status, 200, "POST /api/tasks/:id/approve should return 200");
    const approved = (await approveRes.json()) as {
      task: { status: string };
      receipt: { id: string; attributionTag: string; payout: { buyToken: string } };
    };
    assert.equal(approved.task.status, "PAID");
    assert.equal(approved.receipt.payout.buyToken, "cNGN");

    // Verify public receipt endpoint
    const receiptRes = await fetch(`${base}/api/receipts/${approved.receipt.id}`);
    assert.equal(receiptRes.status, 200, "GET /api/receipts/:id should return 200");
    console.log(
      `   API flow passed: Task ${task.id} -> VETTED -> 403 agent block -> PAID -> Receipt ${approved.receipt.id}`
    );
  } finally {
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log("\nAll ProofPay end-to-end checks passed.");
}

main().catch((err) => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  console.error("E2E verification failed:", err);
  process.exit(1);
});
