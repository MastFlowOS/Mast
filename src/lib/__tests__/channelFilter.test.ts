import assert from "node:assert/strict";
import test from "node:test";
import { channelsSatisfied } from "../channelFilter.js";

test("channelsSatisfied handles empty requested channels (no filter)", () => {
  const candidate = { email: null, phone: null, instagram: null, website: null };
  assert.equal(channelsSatisfied(candidate, []), true);
});

test("channelsSatisfied handles ['email', 'phone'] requirement", () => {
  const full = { email: "a@b.com", phone: "+1 (312) 783-8373", website: "https://a.com" };
  const phoneOnly = { email: "", phone: "+1 (312) 783-8373", website: "https://a.com" };
  const emailOnly = { email: "a@b.com", phone: null, website: "https://a.com" };

  assert.equal(channelsSatisfied(full, ["email", "phone"]), true);
  assert.equal(channelsSatisfied(phoneOnly, ["email", "phone"]), false);
  assert.equal(channelsSatisfied(emailOnly, ["email", "phone"]), false);
});

test("channelsSatisfied handles ['website', 'instagram'] requirement", () => {
  const full = { website: "https://a.com", instagram: "https://instagram.com/foo" };
  const siteOnly = { website: "https://a.com", instagram: "" };

  assert.equal(channelsSatisfied(full, ["website", "instagram"]), true);
  assert.equal(channelsSatisfied(siteOnly, ["website", "instagram"]), false);
});

test("channelsSatisfied handles ['phone'] requirement", () => {
  const phoneNoSite = { phone: "+1 (312) 783-8373", website: null, email: null };
  const noPhone = { phone: "", website: "https://a.com" };

  assert.equal(channelsSatisfied(phoneNoSite, ["phone"]), true);
  assert.equal(channelsSatisfied(noPhone, ["phone"]), false);
});

test("channelsSatisfied handles ['email'] requirement", () => {
  const withEmail = { email: "hello@bakery.com" };
  const noEmail = { email: "   ", phone: "+12125550123" };

  assert.equal(channelsSatisfied(withEmail, ["email"]), true);
  assert.equal(channelsSatisfied(noEmail, ["email"]), false);
});

test("channelsSatisfied handles ['website'] requirement", () => {
  const withSite = { website: "https://site.org" };
  const noSite = { website: "", phone: "+12125550123" };

  assert.equal(channelsSatisfied(withSite, ["website"]), true);
  assert.equal(channelsSatisfied(noSite, ["website"]), false);
});

test("channelsSatisfied handles ['instagram'] requirement", () => {
  const withIG = { instagram: "https://instagram.com/myhandle" };
  const noIG = { instagram: null };

  assert.equal(channelsSatisfied(withIG, ["instagram"]), true);
  assert.equal(channelsSatisfied(noIG, ["instagram"]), false);
});

test("channelsSatisfied handles ['email', 'instagram'] requirement", () => {
  const Both = { email: "hello@co.com", instagram: "https://instagram.com/co" };
  const EmailOnly = { email: "hello@co.com", instagram: "" };

  assert.equal(channelsSatisfied(Both, ["email", "instagram"]), true);
  assert.equal(channelsSatisfied(EmailOnly, ["email", "instagram"]), false);
});

test("channelsSatisfied handles ['phone', 'website', 'instagram'] requirement", () => {
  const AllThree = { phone: "+12125550123", website: "https://a.com", instagram: "https://instagram.com/acafe" };
  const MissingPhone = { phone: "", website: "https://a.com", instagram: "https://instagram.com/acafe" };

  assert.equal(channelsSatisfied(AllThree, ["phone", "website", "instagram"]), true);
  assert.equal(channelsSatisfied(MissingPhone, ["phone", "website", "instagram"]), false);
});

// PHASE 5 — target-aware discovery stopping made per-round budgets smaller
// and more dynamic; the CRITICAL constraint in that phase is that this
// strict four-channel bar (website + email + phone + instagram) is never
// relaxed to hit those tighter budgets faster. This test pins that bar
// directly, independent of any round-sizing changes.
test("PHASE 5 regression: strict four-channel qualification (website+email+phone+instagram) is unchanged", () => {
  const fourChannels = ["website", "email", "phone", "instagram"];
  const full = {
    website: "https://bizco.com",
    email: "hello@bizco.com",
    phone: "+15551234567",
    instagram: "https://instagram.com/biz",
  };
  assert.equal(channelsSatisfied(full, fourChannels), true);

  // Missing exactly one of the four must still fail — no partial credit,
  // regardless of how close to the target the round's budget is.
  for (const missing of fourChannels) {
    const partial = { ...full, [missing]: "" };
    assert.equal(
      channelsSatisfied(partial, fourChannels),
      false,
      `candidate missing only '${missing}' must NOT satisfy the strict four-channel requirement`,
    );
  }
});

