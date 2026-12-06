import { useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import {
  UserCheck,
  Search,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Mail,
  Phone,
  Instagram,
  Linkedin,
  Copy,
  Check,
  Loader2,
  ShieldCheck,
  AlertCircle,
} from "lucide-react";
import { toast } from "sonner";
import { getLeadOwner, type Lead, type OwnerProfile } from "@/lib/api";
import { queryKeys, useEnrichLeadOwner } from "@/hooks/use-mast-api";
import { openExternalPopup } from "@/lib/externalPopup";

interface OwnerProfileAccordionProps {
  lead: Lead;
  defaultOpen?: boolean;
  onSelectChannel?: (channel: "email" | "instagram" | "phone") => void;
}

const SOURCE_LABELS: Record<string, string> = {
  schema_jsonld: "Website Metadata",
  hunter_api: "Hunter",
  apollo_api: "Apollo",
  yelp_owner: "Yelp Owner Bio",
  website_about: "Website About/Team",
  linkedin_search: "LinkedIn Search",
  ai_extractor: "AI Page Extraction",
  google_maps_reply: "Google Review Reply",
  rdap_whois: "Domain WHOIS/RDAP",
  instagram_bio: "Instagram Bio",
  biolink_hub: "Bio Link Page",
  wp_users: "WordPress Author",
  meta_author: "Site Author Tag",
  facebook_page: "Facebook Page",
  website_legal: "Privacy / Legal Page",
  website_home: "Website Homepage",
  parent_company: "Parent Company Site",
  google_news: "Press & News",
  wikipedia: "Wikipedia",
  search_owner: "Web Search",
  search_registry: "Business Registry",
};

function EmailStatusBadge({ status }: { status: OwnerProfile["emailStatus"] }) {
  if (status === "verified") {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
        <ShieldCheck className="size-2.5" /> Verified
      </span>
    );
  }
  if (status === "catch_all") {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
        <AlertCircle className="size-2.5" /> Catch-all
      </span>
    );
  }
  if (status === "unverified") {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-muted text-muted-foreground border border-border/60">
        Unverified
      </span>
    );
  }
  return null;
}

export function OwnerProfileAccordion({
  lead,
  defaultOpen = false,
  onSelectChannel,
}: OwnerProfileAccordionProps) {
  const queryClient = useContext(QueryClientContext);
  const [isOpen, setIsOpen] = useState(defaultOpen || Boolean(lead.ownerProfile?.status === "found"));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const [liveOwner, setLiveOwner] = useState<OwnerProfile | null>(lead.ownerProfile ?? null);

  const enrichOwner = useEnrichLeadOwner(lead.id);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setLiveOwner(lead.ownerProfile ?? null);
    setIsOpen(defaultOpen || Boolean(lead.ownerProfile?.status === "found"));
    setIsPolling(false);
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, [lead.id, lead.ownerProfile, defaultOpen]);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
      }
    };
  }, []);

  const owner = liveOwner;
  const isBusy = enrichOwner.isPending || isPolling;

  const handleCopy = (val: string, label: string) => {
    void navigator.clipboard.writeText(val);
    setCopiedKey(label);
    toast.success(`${label} copied`);
    window.setTimeout(() => setCopiedKey(null), 1800);
  };

  const startPolling = (previousTimestamp: string | null) => {
    if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    setIsPolling(true);
    let attempts = 0;
    pollTimerRef.current = window.setInterval(async () => {
      attempts += 1;
      try {
        const res = await getLeadOwner(lead.id);
        const changed = Boolean(
          res.ownerEnrichedAt && res.ownerEnrichedAt !== previousTimestamp,
        );
        if (changed || attempts >= 25) {
          if (pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          setIsPolling(false);
          if (res.ownerProfile) {
            setLiveOwner(res.ownerProfile);
            setIsOpen(true);
            queryClient?.setQueryData(queryKeys.leadOwner(lead.id), res);
            void queryClient?.invalidateQueries({ queryKey: queryKeys.lead(lead.id) });
            void queryClient?.invalidateQueries({ queryKey: ["mast", "leads"] });
            if (res.ownerProfile.status === "found") {
              toast.success(`Found owner: ${res.ownerProfile.name}`);
            } else {
              toast.info("No verified owner found across public sources.");
            }
          } else if (attempts >= 25) {
            toast.info("Owner search is still finishing in the background.");
          }
        }
      } catch {
        if (attempts >= 25 && pollTimerRef.current) {
          window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setIsPolling(false);
        }
      }
    }, 2000);
  };

  const handleFindOwner = async (refresh = false) => {
    const previousTimestamp = lead.ownerEnrichedAt ?? owner?.enrichedAt ?? null;
    try {
      const res = await enrichOwner.mutateAsync({ refresh });
      if (res.status === "completed" && res.ownerProfile) {
        setLiveOwner(res.ownerProfile);
        setIsOpen(true);
        toast.success(
          res.ownerProfile.status === "found"
            ? `Found owner: ${res.ownerProfile.name}${res.cached ? " (cached)" : ""}`
            : "No verified owner found across public sources.",
        );
      } else {
        setIsOpen(true);
        startPolling(previousTimestamp);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not run owner lookup");
    }
  };

  return (
    <div
      data-testid="owner-profile-accordion"
      className="rounded-xl border border-border/80 bg-card/40 overflow-hidden"
    >
      {/* Collapsible Header nested inside the Business */}
      <div className="flex items-center justify-between gap-2 p-3.5">
        <button
          type="button"
          onClick={() => setIsOpen((v) => !v)}
          className="flex items-center gap-2 min-w-0 flex-1 text-left"
        >
          <UserCheck className={`size-4 shrink-0 ${owner?.status === "found" ? "text-emerald-400" : "text-indigo-400"}`} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-semibold text-foreground truncate">
                {owner?.status === "found" && owner.name ? owner.name : "Business Owner"}
              </span>
              {owner?.status === "found" && owner.role && (
                <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-indigo-500/15 text-indigo-300 border border-indigo-500/25 truncate max-w-[120px]">
                  {owner.role}
                </span>
              )}
              {owner?.status === "not_found" && (
                <span className="px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-muted text-muted-foreground">
                  Not found
                </span>
              )}
            </div>
            {owner?.status === "found" && (
              <p className="text-[10px] text-muted-foreground truncate mt-0.5">
                {owner.email || (owner.instagram ? `@${owner.instagram}` : owner.phone || "Direct profile found")}
              </p>
            )}
          </div>
          {isOpen ? (
            <ChevronUp className="size-4 text-muted-foreground shrink-0" />
          ) : (
            <ChevronDown className="size-4 text-muted-foreground shrink-0" />
          )}
        </button>

        <button
          type="button"
          onClick={() => void handleFindOwner(Boolean(owner))}
          disabled={isBusy}
          data-testid="find-owner-button"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 transition-colors disabled:opacity-50 shrink-0"
        >
          {isBusy ? (
            <>
              <Loader2 className="size-3 animate-spin" />
              <span>Searching…</span>
            </>
          ) : owner ? (
            <>
              <RefreshCw className="size-3" />
              <span>Refresh</span>
            </>
          ) : (
            <>
              <Search className="size-3" />
              <span>Find Owner</span>
            </>
          )}
        </button>
      </div>

      {/* Collapsible Dropdown Content */}
      {isOpen && (
        <div className="p-3.5 pt-2.5 border-t border-border/40 space-y-2.5 text-xs">
          {isBusy ? (
            <div className="flex items-center gap-2 py-3 text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-indigo-400 shrink-0" />
              <span>Checking website, socials, LinkedIn, Yelp &amp; WHOIS…</span>
            </div>
          ) : !owner ? (
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              Click <span className="text-foreground font-medium">Find Owner</span> to scrape the owner&apos;s name, direct email, phone, and personal socials for 1-to-1 outreach.
            </p>
          ) : owner.status !== "found" ? (
            <div className="space-y-1.5">
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                No owner name was verified across public pages for {lead.businessName}.
              </p>
              {owner.sources?.length > 0 && (
                <p className="text-[10px] text-muted-foreground/75">
                  Checked: {owner.sources.join(", ")}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {/* Direct Email */}
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/40 px-2.5 py-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Mail className="size-3.5 text-indigo-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] text-muted-foreground">Direct Email</span>
                      <EmailStatusBadge status={owner.emailStatus} />
                    </div>
                    <p className="text-xs font-medium text-foreground truncate">
                      {owner.email || "Not found"}
                    </p>
                  </div>
                </div>
                {owner.email && (
                  <div className="flex items-center gap-1 shrink-0">
                    {onSelectChannel && (
                      <button
                        type="button"
                        onClick={() => onSelectChannel("email")}
                        className="px-2 py-1 rounded text-[10px] font-semibold bg-brand/15 text-brand hover:bg-brand/25 transition-colors"
                      >
                        Draft
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleCopy(owner.email!, "Owner email")}
                      className="p-1 rounded text-muted-foreground hover:text-foreground"
                      title="Copy owner email"
                    >
                      {copiedKey === "Owner email" ? (
                        <Check className="size-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                    </button>
                  </div>
                )}
              </div>

              {/* Direct Phone */}
              {owner.phone && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/40 px-2.5 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Phone className="size-3.5 text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <span className="text-[10px] text-muted-foreground block">Direct Phone</span>
                      <a
                        href={`tel:${owner.phone}`}
                        className="text-xs font-medium text-foreground hover:underline truncate block"
                      >
                        {owner.phone}
                      </a>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopy(owner.phone!, "Owner phone")}
                    className="p-1 rounded text-muted-foreground hover:text-foreground shrink-0"
                    title="Copy phone"
                  >
                    {copiedKey === "Owner phone" ? (
                      <Check className="size-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                  </button>
                </div>
              )}

              {/* Personal Instagram */}
              {owner.instagram && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/40 px-2.5 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Instagram className="size-3.5 text-pink-400 shrink-0" />
                    <div className="min-w-0">
                      <span className="text-[10px] text-muted-foreground block">Personal Instagram</span>
                      <button
                        type="button"
                        onClick={() => openExternalPopup(`https://instagram.com/${owner.instagram}`)}
                        className="text-xs font-medium text-foreground hover:underline truncate block"
                      >
                        @{owner.instagram}
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {onSelectChannel && (
                      <button
                        type="button"
                        onClick={() => onSelectChannel("instagram")}
                        className="px-2 py-1 rounded text-[10px] font-semibold bg-brand/15 text-brand hover:bg-brand/25 transition-colors"
                      >
                        DM
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleCopy(`@${owner.instagram}`, "Owner Instagram")}
                      className="p-1 rounded text-muted-foreground hover:text-foreground"
                      title="Copy Instagram handle"
                    >
                      {copiedKey === "Owner Instagram" ? (
                        <Check className="size-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              )}

              {/* Personal LinkedIn */}
              {owner.linkedin && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/40 px-2.5 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Linkedin className="size-3.5 text-sky-400 shrink-0" />
                    <div className="min-w-0">
                      <span className="text-[10px] text-muted-foreground block">LinkedIn</span>
                      <button
                        type="button"
                        onClick={() => openExternalPopup(owner.linkedin!)}
                        className="text-xs font-medium text-sky-300 hover:underline truncate block text-left"
                      >
                        {owner.linkedin.replace(/^https?:\/\/(www\.)?/, "")}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Source & Confidence */}
              <div className="pt-1 flex items-center justify-between text-[10px] text-muted-foreground">
                <span>
                  Source: {SOURCE_LABELS[owner.source ?? ""] ?? owner.source ?? "OSINT"}
                </span>
                <span>Confidence: {owner.confidence}%</span>
              </div>

              {owner.evidence?.length > 0 && (
                <p className="text-[10px] text-muted-foreground/80 leading-relaxed border-t border-border/30 pt-1.5">
                  {owner.evidence[0]}
                </p>
              )}

              {owner.candidates?.length > 0 && (
                <div className="border-t border-border/30 pt-1.5 space-y-0.5">
                  <span className="text-[10px] font-medium text-muted-foreground">Other team members:</span>
                  {owner.candidates.map((c, idx) => (
                    <p key={idx} className="text-[10px] text-muted-foreground/80">
                      • {c.name} ({c.role})
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
