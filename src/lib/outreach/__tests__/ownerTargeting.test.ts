import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { generateFreeOutreach } from "../pipeline";
import { buildOutreachPrompt } from "../../outreachPrompt";
import type { Lead } from "../../api";

const sampleLead: Lead = {
  id: 901,
  businessName: "Bloom Bakery",
  niche: "Bakery",
  email: "info@bloombakery.com",
  website: "https://bloombakery.com",
  status: "new",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ownerProfile: {
    status: "found",
    name: "Sarah Jenkins",
    firstName: "Sarah",
    lastName: "Jenkins",
    role: "Founder",
    email: "sarah@bloombakery.com",
    emailStatus: "verified",
    phone: "+15551234567",
    instagram: "sarah_bakes",
    linkedin: "https://linkedin.com/in/sarahjenkins",
    source: "website_about",
    sources: ["website_about"],
    confidence: 92,
    evidence: ["About page: Founded by Sarah Jenkins"],
    candidates: [],
    enrichedAt: new Date().toISOString(),
  },
};

describe("Owner Targeting in Outreach", () => {
  test("generateFreeOutreach greets owner by first name when target is owner", () => {
    const res = generateFreeOutreach({
      lead: sampleLead,
      profession: "graphic_design",
      templateKey: "initial",
      channel: "email",
      target: "owner",
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.match(res.body, /Sarah/);
    }
  });

  test("generateFreeOutreach omits owner name when target is business", () => {
    const res = generateFreeOutreach({
      lead: sampleLead,
      profession: "graphic_design",
      templateKey: "initial",
      channel: "email",
      target: "business",
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.doesNotMatch(res.body, /Sarah/);
    }
  });

  test("buildOutreachPrompt passes ownerFirstName only when target is owner", () => {
    const ownerPrompt = buildOutreachPrompt({
      channel: "email",
      action: "generate",
      tone: "friendly",
      lead: {
        businessName: "Bloom Bakery",
        target: "owner",
        ownerName: "Sarah Jenkins",
        ownerFirstName: "Sarah",
        ownerRole: "Founder",
      },
    });
    const ownerUser = JSON.parse(ownerPrompt.user);
    assert.equal(ownerUser.leadData.outreachTarget, "owner");
    assert.equal(ownerUser.leadData.ownerFirstName, "Sarah");

    const bizPrompt = buildOutreachPrompt({
      channel: "email",
      action: "generate",
      tone: "friendly",
      lead: {
        businessName: "Bloom Bakery",
        target: "business",
        ownerName: "Sarah Jenkins",
        ownerFirstName: "Sarah",
      },
    });
    const bizUser = JSON.parse(bizPrompt.user);
    assert.equal(bizUser.leadData.outreachTarget, "business");
    assert.equal(bizUser.leadData.ownerFirstName, undefined);
  });
});
