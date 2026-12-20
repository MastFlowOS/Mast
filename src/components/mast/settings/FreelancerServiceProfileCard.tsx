import { useEffect, useMemo, useState } from "react";
import { Briefcase, Check, Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import {
  FOCUS_AREA_LABELS,
  PROFESSION_SLUGS,
  labelForProfessionSlug,
  professionSlugForLabel,
  type ProfessionSlug,
} from "@/lib/professions";
import {
  buildFreelancerServiceProfile,
  getDefaultServicesForProfession,
  getServicesForProfession,
  parseFreelancerServiceProfile,
  serializeServiceProfileToSettings,
} from "@/opportunityIntelligence/serviceCatalog";
import { saveFreelancerServiceProfileApi } from "@/lib/api";
import { useSaveSettings, useSettings } from "@/hooks/use-mast-api";

export function FreelancerServiceProfileCard() {
  const { data: settings } = useSettings();
  const saveSettings = useSaveSettings();

  const parsedInitial = useMemo(
    () => parseFreelancerServiceProfile(settings as Record<string, unknown> | undefined),
    [settings],
  );

  const [professionSlug, setProfessionSlug] = useState<ProfessionSlug>(
    parsedInitial?.professionSlug ?? "programming_tech",
  );
  const [selectedServices, setSelectedServices] = useState<string[]>(
    parsedInitial?.services ?? getDefaultServicesForProfession("programming_tech"),
  );
  const [specializationsText, setSpecializationsText] = useState<string>(
    parsedInitial?.specializations.join(", ") ?? "",
  );
  const [customDescription, setCustomDescription] = useState<string>(
    parsedInitial?.customDescription ?? "",
  );
  const [initialized, setInitialized] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (initialized || !parsedInitial) return;
    setProfessionSlug(parsedInitial.professionSlug);
    setSelectedServices(parsedInitial.services);
    setSpecializationsText(parsedInitial.specializations.join(", "));
    setCustomDescription(parsedInitial.customDescription ?? "");
    setInitialized(true);
  }, [initialized, parsedInitial]);

  const availableServices = useMemo(
    () => getServicesForProfession(professionSlug),
    [professionSlug],
  );

  const handleProfessionChange = (nextSlug: ProfessionSlug) => {
    setProfessionSlug(nextSlug);
    setSelectedServices(getDefaultServicesForProfession(nextSlug));
  };

  const toggleService = (serviceId: string) => {
    setSelectedServices((prev) => {
      if (prev.includes(serviceId)) {
        if (prev.length === 1) return prev; // keep at least 1 service
        return prev.filter((id) => id !== serviceId);
      }
      return [...prev, serviceId];
    });
  };

  const previewProfile = useMemo(() => {
    const specs = specializationsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return buildFreelancerServiceProfile({
      professionSlug,
      services: selectedServices,
      specializations: specs,
      customDescription,
      profileVersion: (parsedInitial?.profileVersion ?? 0) + 1,
    });
  }, [professionSlug, selectedServices, specializationsText, customDescription, parsedInitial?.profileVersion]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const specs = specializationsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      try {
        await saveFreelancerServiceProfileApi({
          professionSlug,
          services: selectedServices,
          specializations: specs,
          customDescription: customDescription.trim() || null,
        });
      } catch {
        // Fallback to direct settings persistence when backend API is unavailable
        const label = labelForProfessionSlug(professionSlug) ?? FOCUS_AREA_LABELS[0];
        await saveSettings.mutateAsync({
          settings: serializeServiceProfileToSettings(previewProfile, label),
        });
      }
      toast.success("Freelancer focus & services saved — new opportunity audits will match your updated profile.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save freelancer service profile.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-2xl border border-border bg-card p-6 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="size-9 rounded-xl bg-brand/10 border border-brand/20 grid place-items-center text-brand">
            <Briefcase className="size-4" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-foreground">Freelancer Focus &amp; Services</h3>
            <p className="text-xs text-muted-foreground">
              Determines which Council of Critics evaluate discovered businesses and which opportunities match your scope.
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono bg-muted text-muted-foreground border border-border shrink-0">
          <Sparkles className="size-3 text-brand" /> {previewProfile.serviceProfileHash}
        </span>
      </div>

      {/* Primary Focus Area (all 12 canonical focus areas) */}
      <div className="space-y-2">
        <label className="block text-xs font-semibold text-muted-foreground">
          Primary Focus Area
        </label>
        <select
          value={professionSlug}
          onChange={(e) => {
            const val = e.target.value as ProfessionSlug;
            if ((PROFESSION_SLUGS as readonly string[]).includes(val)) {
              handleProfessionChange(val);
            }
          }}
          className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand/30"
        >
          {FOCUS_AREA_LABELS.map((label) => {
            const slug = professionSlugForLabel(label)!;
            return (
              <option key={slug} value={slug}>
                {label}
              </option>
            );
          })}
        </select>
      </div>

      {/* Concrete Services for this Focus Area */}
      <div className="space-y-2">
        <label className="block text-xs font-semibold text-muted-foreground">
          Specific Services You Offer
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {availableServices.map((service) => {
            const active = selectedServices.includes(service.id);
            return (
              <button
                key={service.id}
                type="button"
                onClick={() => toggleService(service.id)}
                className={`text-left rounded-xl border p-3 transition-all ${
                  active
                    ? "border-brand/50 bg-brand/10 text-foreground"
                    : "border-border bg-background/60 text-muted-foreground hover:border-border/80 hover:text-foreground"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{service.label}</span>
                  {active && <Check className="size-3.5 text-brand shrink-0" />}
                </div>
                <p className="text-[11px] text-muted-foreground mt-0.5 line-clamp-2">
                  {service.shortDescription}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Optional Specializations & Custom Description */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <label className="block text-xs font-semibold text-muted-foreground">
            Optional Specializations (comma-separated)
          </label>
          <input
            type="text"
            value={specializationsText}
            onChange={(e) => setSpecializationsText(e.target.value)}
            placeholder="e.g. Shopify, Restaurants, Local Service SMBs"
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-brand/30"
          />
        </div>
        <div className="space-y-1.5">
          <label className="block text-xs font-semibold text-muted-foreground">
            Optional Service Description (max 500 chars)
          </label>
          <input
            type="text"
            maxLength={500}
            value={customDescription}
            onChange={(e) => setCustomDescription(e.target.value)}
            placeholder="Briefly describe the type of client work you deliver"
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-brand/30"
          />
        </div>
      </div>

      <div className="flex items-center justify-between pt-2 border-t border-border/60">
        <p className="text-[11px] text-muted-foreground">
          Updating services creates a new profile hash; historical lead audits keep their original hash until re-audited.
        </p>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-brand text-brand-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-60 transition-opacity shrink-0"
        >
          {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
          Save Services
        </button>
      </div>
    </div>
  );
}
