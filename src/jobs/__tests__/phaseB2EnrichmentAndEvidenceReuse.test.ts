import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildEvidenceBundle,
  isEvidenceSnapshotReusable,
  MAX_EVIDENCE_FRESHNESS_MS,
} from "../../opportunityIntelligence/evidenceCollector.js";
import { collectOrLoadSharedEvidence, opportunityAuditDeps } from "../opportunityAuditJob.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");

describe("Phase B PR 2 — Enrichment Deferral & Shared Evidence Reuse", () => {
  describe("1. 24-hour Freshness & Usability Policy (isEvidenceSnapshotReusable)", () => {
    const bizId = "biz-reuse-1";
    const now = Date.parse("2026-12-23T00:00:00.000Z");

    const makeBundle = (websiteAccess: "reachable" | "unreachable" | "blocked" | "unverifiable" | "unknown" | "missing") => {
      const b = buildEvidenceBundle(
        {
          id: bizId,
          name: "Reuse Coffee",
          category: "Coffee shop",
          website: websiteAccess === "missing" ? null : "https://reusecoffee.io",
        },
        websiteAccess === "missing"
          ? undefined
          : {
              httpSnapshot: {
                checked: true,
                reachable: websiteAccess === "reachable",
                statusCode: websiteAccess === "blocked" ? 403 : websiteAccess === "reachable" ? 200 : null,
                wafBlocked: websiteAccess === "blocked",
                isJsShell: websiteAccess === "unverifiable",
                ctaLabels: websiteAccess === "reachable" ? ["Order Now"] : [],
                imageCount: websiteAccess === "reachable" ? 5 : 0,
                heroHeadline: websiteAccess === "reachable" ? "Reuse Coffee" : null,
                htmlTextLength: websiteAccess === "reachable" ? 500 : 0,
              },
              collectedAt: new Date(now - 60_000).toISOString(),
            },
      );
      b.websiteAccess = websiteAccess;
      return b;
    };

    it("reuses fresh (<= 24h), unexpired, reachable snapshot", () => {
      const snap = makeBundle("reachable");
      assert.equal(
        isEvidenceSnapshotReusable({
          businessId: bizId,
          snapshot: snap,
          collectedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
          expiresAt: new Date(now + 22 * 60 * 60 * 1000).toISOString(),
          nowMs: now,
        }),
        true,
      );
    });

    it("rejects snapshot older than 24h even if expires_at is still in the future", () => {
      const snap = makeBundle("reachable");
      assert.equal(
        isEvidenceSnapshotReusable({
          businessId: bizId,
          snapshot: snap,
          collectedAt: new Date(now - (MAX_EVIDENCE_FRESHNESS_MS + 1000)).toISOString(),
          expiresAt: new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString(),
          nowMs: now,
        }),
        false,
      );
    });

    it("rejects expired snapshot", () => {
      const snap = makeBundle("reachable");
      assert.equal(
        isEvidenceSnapshotReusable({
          businessId: bizId,
          snapshot: snap,
          collectedAt: new Date(now - 1000).toISOString(),
          expiresAt: new Date(now - 1).toISOString(),
          nowMs: now,
        }),
        false,
      );
    });

    it("never reuses unusable websiteAccess states (unreachable, blocked, unverifiable, unknown)", () => {
      for (const state of ["unreachable", "blocked", "unverifiable", "unknown"] as const) {
        const snap = makeBundle(state);
        assert.equal(
          isEvidenceSnapshotReusable({
            businessId: bizId,
            snapshot: snap,
            collectedAt: new Date(now - 60_000).toISOString(),
            expiresAt: new Date(now + MAX_EVIDENCE_FRESHNESS_MS).toISOString(),
            nowMs: now,
          }),
          false,
          `expected ${state} to trigger fresh fallback`,
        );
      }
    });
  });

  describe("2. Council collectOrLoadSharedEvidence Reuse vs. Fallback", () => {
    it("reuses fresh reachable snapshot with ZERO inspectWebsiteSnapshot calls", async () => {
      const bizId = "biz-council-hit";
      const nowIso = new Date().toISOString();
      const expiresIso = new Date(Date.now() + MAX_EVIDENCE_FRESHNESS_MS).toISOString();
      const cachedBundle = buildEvidenceBundle(
        { id: bizId, name: "Hit Coffee", category: "Coffee shop", website: "https://hitcoffee.io" },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            ctaLabels: ["Order Now"],
            imageCount: 4,
            heroHeadline: "Hit Coffee",
            htmlTextLength: 400,
          },
          collectedAt: nowIso,
        },
      );

      let inspectCalls = 0;
      const fakeDb: any = {
        from(table: string) {
          return {
            select() { return this; },
            eq() { return this; },
            async maybeSingle() {
              if (table === "business_evidence_snapshots") {
                return { data: { snapshot: cachedBundle, collected_at: nowIso, expires_at: expiresIso }, error: null };
              }
              return { data: null, error: null };
            },
          };
        },
      };

      const res = await collectOrLoadSharedEvidence(bizId, {
        deps: {
          ...opportunityAuditDeps,
          db: fakeDb,
          inspectWebsiteSnapshot: async () => {
            inspectCalls += 1;
            throw new Error("should not refetch");
          },
        },
      });

      assert.equal(inspectCalls, 0);
      assert.equal(res.evidenceHash, cachedBundle.evidenceHash);
    });

    it("falls back to inspectWebsiteSnapshot when cached snapshot is stale (>24h)", async () => {
      const bizId = "biz-council-stale";
      const staleIso = new Date(Date.now() - (MAX_EVIDENCE_FRESHNESS_MS + 60_000)).toISOString();
      const expiresIso = new Date(Date.now() + 60_000).toISOString();
      const staleBundle = buildEvidenceBundle(
        { id: bizId, name: "Stale Coffee", category: "Coffee shop", website: "https://stalecoffee.io" },
        {
          httpSnapshot: {
            checked: true,
            reachable: true,
            statusCode: 200,
            ctaLabels: ["Order Now"],
            imageCount: 4,
            heroHeadline: "Stale Coffee",
            htmlTextLength: 400,
          },
          collectedAt: staleIso,
        },
      );

      let inspectCalls = 0;
      let upserted = false;
      const fakeDb: any = {
        from(table: string) {
          return {
            select() { return this; },
            eq() { return this; },
            async maybeSingle() {
              if (table === "business_evidence_snapshots") {
                return { data: { snapshot: staleBundle, collected_at: staleIso, expires_at: expiresIso }, error: null };
              }
              return { data: null, error: null };
            },
            async single() {
              return {
                data: { id: bizId, name: "Stale Coffee", category: "Coffee shop", website: "https://stalecoffee.io" },
                error: null,
              };
            },
            async upsert() {
              if (table === "business_evidence_snapshots") upserted = true;
              return { error: null };
            },
          };
        },
      };

      const res = await collectOrLoadSharedEvidence(bizId, {
        deps: {
          ...opportunityAuditDeps,
          db: fakeDb,
          inspectWebsiteSnapshot: async () => {
            inspectCalls += 1;
            return {
              checked: true,
              reachable: true,
              url: "https://stalecoffee.io",
              finalUrl: "https://stalecoffee.io",
              statusCode: 200,
              https: true,
              title: "Stale Coffee",
              metaDescription: "Fresh coffee",
              cmsOrTech: [],
              bookingTools: [],
              analyticsTools: [],
              emailsFound: [],
              socialLinks: [],
              ownerHints: [],
              hasContactForm: false,
              hasMobileViewport: true,
              ctaLabels: ["Order Online"],
              imageCount: 6,
              heroHeadline: "Fresh Coffee",
              htmlTextLength: 600,
              error: null,
            };
          },
        },
      });

      assert.equal(inspectCalls, 1);
      assert.equal(upserted, true);
      assert.equal(res.websiteAccess, "reachable");
    });
  });

  describe("3. Wiring Verification (Python defer_scoring & Shared Snapshot Persistence)", () => {
    it("engine_enrichment_bridge.py gates ScoringWorker behind defer_scoring and emits homepage_html", () => {
      const pySrc = readFileSync(path.join(repoRoot, "mast-lead-engine", "engine_enrichment_bridge.py"), "utf8");
      assert.match(pySrc, /defer_scoring\s*=\s*bool\(payload\.get\("defer_scoring"\)\)/);
      assert.match(pySrc, /score_obj\s*=\s*None\s+if\s+defer_scoring\s+else\s+ScoringWorker\(\)\.process\(enriched\)/);
      assert.match(pySrc, /"homepage_html":/);
    });

    it("businessProcessingJob.ts persists reachable shared snapshots before deferred scoring exit", () => {
      const jobSrc = readFileSync(path.join(repoRoot, "src", "jobs", "businessProcessingJob.ts"), "utf8");
      assert.match(jobSrc, /extractWebsiteSignalsFromHtml\(/);
      assert.match(jobSrc, /if\s*\(bundle\.websiteAccess === "reachable"\)/);
      assert.match(jobSrc, /from\("business_evidence_snapshots"\)\.upsert/);
    });
  });
});
