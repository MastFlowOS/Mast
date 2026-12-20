import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Mail,
  Globe2,
  Bell,
  Trash2,
  Lock,
  Eye,
  EyeOff,
  Check,
  X,
  AlertTriangle,
  User,
  Building2,
  Copy,
  Save,
  Calendar,
  ChevronDown,
  Power,
  Layers,
  Search,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Users,
  Sparkles,
  CalendarCheck2,
  ShieldCheck,
  Inbox,
} from "lucide-react";
import { supabase } from "@/lib/supabase";
import { ApiError } from "@/lib/api";
import { deriveSmtpDisplayStatus, hasUnsavedSmtpChanges } from "@/lib/smtpStatus";
import {
  useMe,
  useAccount,
  useSaveSettings,
  useSettings,
  usePauseWorkspace,
  useEnableWorkspace,
  useDeleteWorkspace,
  useTestSmtpConnection,
  useSmtpSettings,
  useSaveSmtpSettings,
  useDeleteSmtpSettings,
  queryKeys,
} from "@/hooks/use-mast-api";
import { cn } from "@/lib/utils";
import { COUNTRIES, REGION_NAMES } from "@/lib/geo/countries";
import { GLOBAL_SCOPE } from "@/lib/geo/scope";
import { RegionMark, RegionOption } from "@/components/mast/discover/TargetRegionCard";
import { ReplyObservationCard } from "@/components/mast/settings/ReplyObservationCard";
import { TeamSeatsCard } from "@/components/mast/settings/TeamSeatsCard";
import { OutreachPlaybooksCard } from "@/components/mast/settings/OutreachPlaybooksCard";
import { FreelancerServiceProfileCard } from "@/components/mast/settings/FreelancerServiceProfileCard";
import { BookingSyncCard } from "@/components/mast/settings/BookingSyncCard";
import { SafetyDeliverabilityCard } from "@/components/mast/settings/SafetyDeliverabilityCard";
import { AVATAR_OUTPUT_SIZE, clampPan, computeMinScale, computeSourceRect } from "@/lib/avatarCrop";

export const Route = createFileRoute("/dashboard/settings")({
  head: () => ({ meta: [{ title: "Settings — Mast" }] }),
  component: SettingsPage,
});

// ─── Constants ────────────────────────────────────────────────────────────────

const COUNTRY_NAMES: string[] = COUNTRIES.map((c) => c.name).sort((a, b) => a.localeCompare(b));
const BROAD_SCOPES: string[] = [...REGION_NAMES, GLOBAL_SCOPE];

type SettingsSectionId =
  | "general"
  | "team"
  | "notifications"
  | "email"
  | "replies"
  | "playbooks"
  | "booking"
  | "safety"
  | "danger";

interface SettingsNavItem {
  id: SettingsSectionId;
  label: string;
  icon: typeof User;
}

interface SettingsNavGroup {
  title: string;
  items: SettingsNavItem[];
}

const SETTINGS_NAV_GROUPS: SettingsNavGroup[] = [
  {
    title: "Workspace",
    items: [
      { id: "general", label: "General & Discovery", icon: User },
      { id: "team", label: "Team & Seats", icon: Users },
      { id: "notifications", label: "Notifications", icon: Bell },
    ],
  },
  {
    title: "Outreach & AI",
    items: [
      { id: "email", label: "Email & Sender", icon: Mail },
      { id: "replies", label: "Reply Observation", icon: Inbox },
      { id: "playbooks", label: "AI Playbooks", icon: Sparkles },
      { id: "booking", label: "Booking Sync", icon: CalendarCheck2 },
    ],
  },
  {
    title: "Safety & Account",
    items: [
      { id: "safety", label: "Deliverability & Safety", icon: ShieldCheck },
      { id: "danger", label: "Danger Zone", icon: AlertTriangle },
    ],
  },
];

const VALID_SETTINGS_SECTIONS = new Set<SettingsSectionId>(
  SETTINGS_NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id)),
);

function getInitialSettingsSection(): SettingsSectionId {
  if (typeof window === "undefined") return "general";
  const param = new URLSearchParams(window.location.search).get("section");
  if (param && VALID_SETTINGS_SECTIONS.has(param as SettingsSectionId)) {
    return param as SettingsSectionId;
  }
  return "general";
}

interface SettingsBaseline {
  fullName: string;
  workspaceName: string;
  website: string;
  defaultRegions: string[];
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  smtpPassword: string;
  smtpEncryption: string;
  senderName: string;
  senderEmail: string;
  replyTo: string;
  signature: string;
  notifyBilling: boolean;
  notifyNewLeads: boolean;
  notifyCreditLimit: boolean;
  notifyAnnouncements: boolean;
  notifyCreditsReset: boolean;
  notifyPlanChanges: boolean;
  notifyOutreachReplies: boolean;
}

// ─── Main Page ────────────────────────────────────────────────────────────────

function SettingsPage() {
  const queryClient = useQueryClient();
  const { data: auth } = useMe();
  const { data: settings } = useSettings();
  const { data: account } = useAccount(!!auth?.user);
  const saveSettings = useSaveSettings();
  const pauseWorkspaceMut = usePauseWorkspace();
  const enableWorkspaceMut = useEnableWorkspace();
  const deleteWorkspaceMut = useDeleteWorkspace();
  const testSmtp = useTestSmtpConnection();
  const saveSmtp = useSaveSmtpSettings();
  const deleteSmtp = useDeleteSmtpSettings();
  // Persisted SMTP config + last test result. Server state is the source of truth.
  const smtpQuery = useSmtpSettings();
  const serverSmtp = smtpQuery.data;

  // Baseline for dirty tracking
  const [baseline, setBaseline] = useState<SettingsBaseline | null>(null);
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(getInitialSettingsSection);

  const selectSection = (section: SettingsSectionId) => {
    setActiveSection(section);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("section", section);
      window.history.replaceState(null, "", url.toString());
    }
  };

  // Profile - initialize immediately from auth user/settings so basic identity renders without delay
  const [fullName, setFullName] = useState(() => auth?.user?.fullName ?? "");
  const [email, setEmail] = useState(() => auth?.user?.email ?? "");
  const [avatarUrl, setAvatarUrl] = useState(() => settings?.avatarUrl ?? auth?.user?.avatarUrl ?? "");
  const [cropModalOpen, setCropModalOpen] = useState(false);
  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);

  // Sync profile details as soon as auth or settings resolves, without waiting for SMTP or billing
  useEffect(() => {
    if (auth?.user?.fullName && !fullName) {
      setFullName(auth.user.fullName);
    }
    if (auth?.user?.email && !email) {
      setEmail(auth.user.email);
    }
    const resolvedAvatar = settings?.avatarUrl ?? auth?.user?.avatarUrl;
    if (resolvedAvatar && !avatarUrl) {
      setAvatarUrl(resolvedAvatar);
    }
  }, [auth?.user, settings?.avatarUrl, fullName, email, avatarUrl]);

  // Workspace
  const [workspaceName, setWorkspaceName] = useState("");
  const [website, setWebsite] = useState("");

  // Default regions (multi-select, matching Discover UI)
  const [defaultRegions, setDefaultRegions] = useState<string[]>([]);

  // Notifications (full original 6 active settings + 2 coming soon)
  const [notifyNewLeads, setNotifyNewLeads] = useState(true);
  const [notifyCreditLimit, setNotifyCreditLimit] = useState(false);
  const [notifyCreditsReset, setNotifyCreditsReset] = useState(false);
  const [notifyPlanChanges, setNotifyPlanChanges] = useState(true);
  const [notifyBilling, setNotifyBilling] = useState(true);
  const [notifyAnnouncements, setNotifyAnnouncements] = useState(true);
  const [notifyOutreachReplies, setNotifyOutreachReplies] = useState(true);

  // Sender identity
  const [senderName, setSenderName] = useState("");
  const [senderEmail, setSenderEmail] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [signature, setSignature] = useState("");

  // SMTP Settings
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("");
  const [smtpUser, setSmtpUser] = useState("");
  const [smtpPassword, setSmtpPassword] = useState("");
  const [smtpEncryption, setSmtpEncryption] = useState("None");
  const [showSmtpPassword, setShowSmtpPassword] = useState(false);

  // Transient UI-only error from the last save/test/disconnect action.
  const [smtpError, setSmtpError] = useState("");

  // Modals & destructive states
  const [showDisableModal, setShowDisableModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleteNameConfirm, setDeleteNameConfirm] = useState("");

  // Change Password state
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmNewPassword, setShowConfirmNewPassword] = useState(false);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordError, setPasswordError] = useState("");

  // Mutating loading states
  const [pausingWorkspace, setPausingWorkspace] = useState(false);
  const [enablingWorkspace, setEnablingWorkspace] = useState(false);
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);

  // File upload ref for avatar
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hasInitializedRef = useRef(false);

  // Initialize values and baseline once settings and auth are available
  useEffect(() => {
    if (hasInitializedRef.current) return;
    if (!settings) return;
    // Wait for the persisted SMTP record (success or failure) so the form never
    // initialises from stale/empty state and then "forgets" the saved config.
    if (smtpQuery.isLoading) return;

    const initialFullName = fullName || auth?.user?.fullName || "";
    const initialEmail = email || auth?.user?.email || "";
    const initialAvatarUrl = avatarUrl || settings.avatarUrl || auth?.user?.avatarUrl || "";
    setFullName(initialFullName);
    setEmail(initialEmail);
    setAvatarUrl(initialAvatarUrl);

    const initialWorkspaceName = settings.workspaceName ?? "MAST Workspace";
    const initialWebsite = settings.website ?? "";
    const initialSenderName = settings.senderName ?? settings.smtpSenderName ?? auth?.user?.fullName ?? "";
    const initialSenderEmail = settings.senderEmail ?? settings.smtpSenderEmail ?? serverSmtp?.username ?? auth?.user?.email ?? "";
    const initialReplyTo = settings.replyTo ?? "";
    const initialSignature = settings.signature ?? "";

    const initialNotifyBilling = settings.notifyBilling !== "false";
    const initialNotifyNewLeads = settings.notifyNewLead !== "false";
    const initialNotifyCreditLimit = settings.notifyCreditLimit === "true";
    const initialNotifyAnnouncements = settings.notifyAnnouncements !== "false";
    const initialNotifyCreditsReset = settings.notifyCreditsReset === "true";
    const initialNotifyPlanChanges = settings.notifyPlanChanges !== "false";
    const initialNotifyOutreachReplies = settings.notifyOutreachReplies !== "false";

    // SMTP comes from the persisted server record. The password is never
    // returned by the server, so the field always starts empty.
    const initialSmtpHost = serverSmtp?.host ?? "";
    const initialSmtpPort = serverSmtp?.port ?? "";
    const initialSmtpUser = serverSmtp?.username ?? "";
    const initialSmtpPassword = "";
    const initialSmtpEncryption = serverSmtp?.encryption ?? "None";

    let initialRegions: string[];
    if (typeof settings.defaultRegions === "string") {
      initialRegions = settings.defaultRegions
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean);
    } else {
      // Brand-new user with no saved region preference: default to ONLY United States
      initialRegions = ["United States"];
    }

    setWorkspaceName(initialWorkspaceName);
    setWebsite(initialWebsite);
    setSenderName(initialSenderName);
    setSenderEmail(initialSenderEmail);
    setReplyTo(initialReplyTo);
    setSignature(initialSignature);

    setNotifyBilling(initialNotifyBilling);
    setNotifyNewLeads(initialNotifyNewLeads);
    setNotifyCreditLimit(initialNotifyCreditLimit);
    setNotifyAnnouncements(initialNotifyAnnouncements);
    setNotifyCreditsReset(initialNotifyCreditsReset);
    setNotifyPlanChanges(initialNotifyPlanChanges);
    setNotifyOutreachReplies(initialNotifyOutreachReplies);

    setSmtpHost(initialSmtpHost);
    setSmtpPort(initialSmtpPort);
    setSmtpUser(initialSmtpUser);
    setSmtpPassword(initialSmtpPassword);
    setSmtpEncryption(initialSmtpEncryption);
    setDefaultRegions(initialRegions);

    setBaseline({
      fullName: initialFullName,
      workspaceName: initialWorkspaceName,
      website: initialWebsite,
      defaultRegions: initialRegions,
      smtpHost: initialSmtpHost,
      smtpPort: initialSmtpPort,
      smtpUser: initialSmtpUser,
      smtpPassword: initialSmtpPassword,
      smtpEncryption: initialSmtpEncryption,
      senderName: initialSenderName,
      senderEmail: initialSenderEmail,
      replyTo: initialReplyTo,
      signature: initialSignature,
      notifyBilling: initialNotifyBilling,
      notifyNewLeads: initialNotifyNewLeads,
      notifyCreditLimit: initialNotifyCreditLimit,
      notifyAnnouncements: initialNotifyAnnouncements,
      notifyCreditsReset: initialNotifyCreditsReset,
      notifyPlanChanges: initialNotifyPlanChanges,
      notifyOutreachReplies: initialNotifyOutreachReplies,
    });
    hasInitializedRef.current = true;
  }, [settings, auth?.user, smtpQuery.isLoading, serverSmtp]);

  // Check whether SMTP is configured
  const isSmtpConfigured = Boolean(
    smtpHost.trim() && smtpPort.trim() && smtpUser.trim() && (smtpPassword.trim() || serverSmtp?.hasPassword)
  );

  const smtpLocal = {
    host: smtpHost,
    port: smtpPort,
    username: smtpUser,
    encryption: smtpEncryption,
    passwordTyped: smtpPassword.length > 0,
  };
  const smtpDisplayStatus = deriveSmtpDisplayStatus({
    server: serverSmtp,
    isLoading: smtpQuery.isLoading,
    loadFailed: smtpQuery.isError,
    isTesting: testSmtp.isPending || saveSmtp.isPending,
    local: smtpLocal,
  });
  const smtpHasUnsaved = hasUnsavedSmtpChanges(serverSmtp, smtpLocal);

  // Dirty detection: checks if any setting differs from baseline
  const isDirty = useMemo(() => {
    if (!baseline) return false;
    if (fullName !== baseline.fullName) return true;
    if (workspaceName !== baseline.workspaceName) return true;
    if (website !== baseline.website) return true;
    if (smtpHost !== baseline.smtpHost) return true;
    if (smtpPort !== baseline.smtpPort) return true;
    if (smtpUser !== baseline.smtpUser) return true;
    if (smtpPassword !== baseline.smtpPassword) return true;
    if (smtpEncryption !== baseline.smtpEncryption) return true;
    if (senderName !== baseline.senderName) return true;
    if (!isSmtpConfigured && senderEmail !== baseline.senderEmail) return true;
    if (replyTo !== baseline.replyTo) return true;
    if (signature !== baseline.signature) return true;
    if (notifyBilling !== baseline.notifyBilling) return true;
    if (notifyNewLeads !== baseline.notifyNewLeads) return true;
    if (notifyCreditLimit !== baseline.notifyCreditLimit) return true;
    if (notifyAnnouncements !== baseline.notifyAnnouncements) return true;
    if (notifyCreditsReset !== baseline.notifyCreditsReset) return true;
    if (notifyPlanChanges !== baseline.notifyPlanChanges) return true;
    if (notifyOutreachReplies !== baseline.notifyOutreachReplies) return true;
    if (
      JSON.stringify([...defaultRegions].sort()) !==
      JSON.stringify([...baseline.defaultRegions].sort())
    ) {
      return true;
    }
    return false;
  }, [
    baseline,
    fullName,
    workspaceName,
    website,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPassword,
    smtpEncryption,
    senderName,
    senderEmail,
    isSmtpConfigured,
    replyTo,
    signature,
    notifyBilling,
    notifyNewLeads,
    notifyCreditLimit,
    notifyAnnouncements,
    notifyCreditsReset,
    notifyPlanChanges,
    notifyOutreachReplies,
    defaultRegions,
  ]);

  const toggleRegion = (r: string) => {
    if (r === "Global") {
      setDefaultRegions(["Global"]);
    } else {
      setDefaultRegions((prev) => {
        const withoutGlobal = prev.filter((x) => x !== "Global");
        if (withoutGlobal.includes(r)) {
          return withoutGlobal.filter((x) => x !== r);
        }
        return [...withoutGlobal, r];
      });
    }
  };

  const removeRegion = (r: string) => {
    setDefaultRegions((prev) => prev.filter((x) => x !== r));
  };

  /** Persist the connection fields (and password, if typed) via the secure API. */
  const persistSmtp = async () => {
    const saved = await saveSmtp.mutateAsync({
      host: smtpHost.trim(),
      port: smtpPort.trim(),
      username: smtpUser.trim(),
      encryption: smtpEncryption,
      ...(smtpPassword ? { password: smtpPassword } : {}),
    });
    // The typed password has been handed to the server; drop it from UI state.
    setSmtpPassword("");
    setBaseline((prev) =>
      prev
        ? {
            ...prev,
            smtpHost: smtpHost.trim(),
            smtpPort: smtpPort.trim(),
            smtpUser: smtpUser.trim(),
            smtpPassword: "",
            smtpEncryption,
          }
        : prev,
    );
    return saved;
  };

  const smtpFieldsComplete = () =>
    Boolean(smtpHost.trim() && smtpPort.trim() && smtpUser.trim() && (smtpPassword || serverSmtp?.hasPassword));

  const handleTestConnection = async () => {
    if (!smtpFieldsComplete()) {
      toast.error("Host, port, username, and password are required to test.");
      return;
    }
    setSmtpError("");
    try {
      // Save first (a no-op when nothing connection-relevant changed), then test
      // the saved configuration server-side. The server persists the result.
      await persistSmtp();
      const result = await testSmtp.mutateAsync();
      if (result.success) {
        toast.success("Connected successfully.");
      } else {
        const errMsg = result.error || "Failed to establish connection.";
        setSmtpError(errMsg);
        toast.error(`SMTP Test Failed: ${errMsg}`);
      }
    } catch (err: any) {
      const errMsg = err?.message || "Could not save or test the SMTP configuration.";
      setSmtpError(errMsg);
      toast.error(errMsg);
    }
  };

  const handleDisconnectSmtp = async () => {
    setSmtpError("");
    try {
      await deleteSmtp.mutateAsync();
      setSmtpHost("");
      setSmtpPort("");
      setSmtpUser("");
      setSmtpPassword("");
      setSmtpEncryption("None");
      setBaseline((prev) =>
        prev
          ? { ...prev, smtpHost: "", smtpPort: "", smtpUser: "", smtpPassword: "", smtpEncryption: "None" }
          : prev,
      );
      toast.success("SMTP configuration removed.");
    } catch (err: any) {
      const errMsg = err?.message || "Could not remove the SMTP configuration.";
      setSmtpError(errMsg);
      toast.error(errMsg);
    }
  };

  const handlePauseWorkspace = async () => {
    setPausingWorkspace(true);
    try {
      await pauseWorkspaceMut.mutateAsync();
      setShowDisableModal(false);
      toast.success("Workspace paused. Access is now restricted.");
    } catch (err: any) {
      toast.error(err.message || "Failed to pause workspace.");
    } finally {
      setPausingWorkspace(false);
    }
  };

  const handleEnableWorkspace = async () => {
    setEnablingWorkspace(true);
    try {
      await enableWorkspaceMut.mutateAsync();
      toast.success("Workspace re-enabled. Full access restored.");
    } catch (err: any) {
      toast.error(err.message || "Failed to enable workspace.");
    } finally {
      setEnablingWorkspace(false);
    }
  };

  const handleDeleteWorkspace = async () => {
    setDeletingWorkspace(true);
    try {
      await deleteWorkspaceMut.mutateAsync();
      localStorage.removeItem("mast_notifications");
      localStorage.removeItem("mast_notification_preferences");
      setShowDeleteModal(false);
      toast.success("Workspace deleted. Redirecting…");
      window.location.assign("/");
    } catch (err: any) {
      toast.error(err.message || "Failed to delete workspace.");
    } finally {
      setDeletingWorkspace(false);
    }
  };

  const save = async () => {
    try {
      // SMTP goes through the secure, server-side encrypted API, not profiles.settings.
      if (smtpHasUnsaved) {
        if (!smtpFieldsComplete()) {
          const msg = "Complete the SMTP host, port, username, and password, or remove the configuration.";
          setSmtpError(msg);
          toast.error(msg);
          return;
        }
        setSmtpError("");
        await persistSmtp();
      }
      const effectiveSenderEmail = isSmtpConfigured ? smtpUser : senderEmail;
      await saveSettings.mutateAsync({
        settings: {
          ...(avatarUrl ? { avatarUrl } : {}),
          workspaceName,
          website,
          defaultRegions: defaultRegions.join(", "),
          senderName,
          senderEmail: effectiveSenderEmail,
          replyTo,
          signature,
          notifyNewLead: notifyNewLeads ? "true" : "false",
          notifyCreditLimit: notifyCreditLimit ? "true" : "false",
          notifyCreditsReset: notifyCreditsReset ? "true" : "false",
          notifyPlanChanges: notifyPlanChanges ? "true" : "false",
          notifyBilling: notifyBilling ? "true" : "false",
          notifyAnnouncements: notifyAnnouncements ? "true" : "false",
          notifyOutreachReplies: notifyOutreachReplies ? "true" : "false",
          smtpSenderName: senderName,
          smtpSenderEmail: effectiveSenderEmail,
        },
        fullName,
      });

      const prefs = {
        notifyNewLead: notifyNewLeads,
        notifyCreditLimit: notifyCreditLimit,
        notifyCreditsReset: notifyCreditsReset,
        notifyPlanChanges: notifyPlanChanges,
        notifyBilling: notifyBilling,
        notifyAnnouncements: notifyAnnouncements,
        notifyOutreachReplies: notifyOutreachReplies,
      };
      localStorage.setItem("mast_notification_preferences", JSON.stringify(prefs));

      if (isSmtpConfigured) {
        setSenderEmail(smtpUser);
      }

      // Reset baseline to current values so save bar hides immediately
      setBaseline({
        fullName,
        workspaceName,
        website,
        defaultRegions: [...defaultRegions],
        smtpHost: smtpHost.trim(),
        smtpPort: smtpPort.trim(),
        smtpUser: smtpUser.trim(),
        smtpPassword: "",
        smtpEncryption,
        senderName,
        senderEmail: effectiveSenderEmail,
        replyTo,
        signature,
        notifyBilling,
        notifyNewLeads,
        notifyCreditLimit,
        notifyAnnouncements,
        notifyCreditsReset,
        notifyPlanChanges,
        notifyOutreachReplies,
      });

      toast.success("Settings saved successfully.");
    } catch (err) {
      toast.error(
        err instanceof ApiError || (err instanceof Error && err.name === "SmtpApiError")
          ? err.message
          : "Could not save settings",
      );
    }
  };

  const discard = () => {
    if (!baseline) return;
    setFullName(baseline.fullName);
    setWorkspaceName(baseline.workspaceName);
    setWebsite(baseline.website);
    setDefaultRegions([...baseline.defaultRegions]);
    setSmtpHost(baseline.smtpHost);
    setSmtpPort(baseline.smtpPort);
    setSmtpUser(baseline.smtpUser);
    setSmtpPassword(baseline.smtpPassword);
    setSmtpEncryption(baseline.smtpEncryption);
    setSenderName(baseline.senderName);
    setSenderEmail(baseline.senderEmail);
    setReplyTo(baseline.replyTo);
    setSignature(baseline.signature);
    setNotifyBilling(baseline.notifyBilling);
    setNotifyNewLeads(baseline.notifyNewLeads);
    setNotifyCreditLimit(baseline.notifyCreditLimit);
    setNotifyAnnouncements(baseline.notifyAnnouncements);
    setNotifyCreditsReset(baseline.notifyCreditsReset);
    setNotifyPlanChanges(baseline.notifyPlanChanges);
    setNotifyOutreachReplies(baseline.notifyOutreachReplies);
    toast.info("Changes discarded.");
  };

  // Workspace metadata
  const createdDate = "Aug 7, 2026";
  const currentPlan = auth?.user?.plan
    ? auth.user.plan.charAt(0).toUpperCase() + auth.user.plan.slice(1)
    : "Free";

  const monthlyLimit = account?.credits?.limit ?? auth?.user?.creditsLimit ?? 300;
  const monthlyUsed = account?.credits?.used ?? auth?.user?.creditsUsed ?? 0;
  const monthlyPct = monthlyLimit > 0 ? Math.min(100, Math.round((monthlyUsed / monthlyLimit) * 100)) : 0;

  const dailyLimit = account?.dailyUsage?.limit ?? 20;
  const dailyUsed = account?.dailyUsage?.used ?? auth?.user?.dailyLeadsUsed ?? 0;
  const dailyPct = dailyLimit > 0 ? Math.min(100, Math.round((dailyUsed / dailyLimit) * 100)) : 0;

  const rawWsId = auth?.user?.id ? `ws_${auth.user.id.replace(/-/g, "").slice(0, 10)}` : "ws_8f3a2c1d9e";
  const displayWsId = `${rawWsId}...`;

  const copyWorkspaceId = () => {
    navigator.clipboard.writeText(auth?.user?.id ? `ws_${auth.user.id}` : rawWsId);
    toast.success("Workspace ID copied to clipboard");
  };

  const avatarInitial = (fullName?.trim()?.[0] || auth?.user?.fullName?.trim()?.[0] || email?.trim()?.[0] || "M").toUpperCase();

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (!file.type.startsWith("image/")) {
        toast.error("Please select a valid image file.");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          setCropImageSrc(reader.result);
          setCropModalOpen(true);
        }
      };
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  };

  // Current date formatted e.g. "Mon, Sep 29, 2026"
  const formattedToday = new Date().toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  return (
    <div className="relative min-h-full p-6 md:p-8 max-w-7xl mx-auto space-y-6 pb-28">
      {/* ── Top Header ──────────────────────────────────────────────────────── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">Settings</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Manage your account, workspace, outreach, and safety preferences.
          </p>
        </div>

        <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-border/80 bg-card/60 text-xs font-medium text-muted-foreground self-start sm:self-auto shrink-0 shadow-sm">
          <Calendar className="size-3.5 text-muted-foreground shrink-0" />
          <span>{formattedToday}</span>
        </div>
      </div>

      {/* ── Mobile / Tablet Horizontal Submenu ──────────────────────────────── */}
      <div className="lg:hidden -mx-1 px-1 overflow-x-auto pb-1">
        <div className="inline-flex items-center gap-1.5 min-w-full">
          {SETTINGS_NAV_GROUPS.flatMap((group) =>
            group.items.map((item) => {
              const Icon = item.icon;
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectSection(item.id)}
                  className={cn(
                    "inline-flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium whitespace-nowrap border transition-all cursor-pointer",
                    isActive
                      ? "bg-blue-600/15 text-blue-300 border-blue-500/40 shadow-sm"
                      : "bg-card/60 text-muted-foreground border-border/60 hover:text-foreground hover:bg-card",
                  )}
                >
                  <Icon className={cn("size-3.5 shrink-0", isActive ? "text-blue-400" : "text-muted-foreground")} />
                  <span>{item.label}</span>
                </button>
              );
            }),
          )}
        </div>
      </div>

      {/* ── Main Two-Column Settings Layout ─────────────────────────────────── */}
      <div className="flex flex-col lg:flex-row items-start gap-6">
        {/* Desktop Sticky Left Submenu */}
        <aside className="hidden lg:block w-56 shrink-0 sticky top-6">
          <nav
            aria-label="Settings sections"
            className="divide-y divide-border/50"
          >
            {SETTINGS_NAV_GROUPS.map((group, groupIdx) => (
              <div
                key={group.title}
                className={cn("space-y-1", groupIdx > 0 && "pt-4 mt-4")}
              >
                <div className="px-3 pb-1 text-[10px] font-bold uppercase tracking-widest text-muted-foreground/80">
                  {group.title}
                </div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeSection === item.id;
                  const isDanger = item.id === "danger";
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => selectSection(item.id)}
                      className={cn(
                        "w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl text-[13px] font-medium transition-all cursor-pointer text-left",
                        isActive
                          ? isDanger
                            ? "bg-destructive/15 text-destructive border border-destructive/30 shadow-xs"
                            : "bg-blue-600/15 text-foreground border border-blue-500/30 shadow-xs"
                          : isDanger
                            ? "text-muted-foreground hover:text-destructive hover:bg-destructive/5 border border-transparent"
                            : "text-muted-foreground hover:text-foreground hover:bg-muted/60 border border-transparent",
                      )}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={cn(
                            "size-4 shrink-0",
                            isActive
                              ? isDanger
                                ? "text-destructive"
                                : "text-blue-400"
                              : "text-muted-foreground",
                          )}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      {isDirty && (item.id === "general" || item.id === "email" || item.id === "notifications") && (
                        <span
                          className="size-1.5 rounded-full bg-amber-400 shrink-0"
                          title="Unsaved changes"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </aside>

        {/* Active Settings Content Panel */}
        <div className="flex-1 min-w-0 w-full space-y-6">
          {activeSection === "general" && (
            <>
              {/* ── Account (Left) + Workspace (Right) ───────────────────────── */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Account Card */}
        <SettingsCard
          icon={User}
          title="Account"
          desc="Manage your personal information."
        >
          <div className="flex flex-col sm:flex-row items-center sm:items-start justify-between gap-6">
            <div className="flex-1 w-full space-y-4">
              <SettingsInput
                label="Name"
                value={fullName}
                onChange={setFullName}
                placeholder="Beboo"
              />

              <div>
                <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
                  Email
                </span>
                <div className="relative">
                  <input
                    value={email}
                    disabled
                    readOnly
                    className="w-full bg-background border border-border/80 px-3.5 py-2.5 pr-10 rounded-xl text-sm text-muted-foreground cursor-not-allowed select-all"
                  />
                  <button
                    type="button"
                    title="Change password"
                    onClick={() => setShowPasswordModal(true)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors p-1"
                  >
                    <Lock className="size-4" />
                  </button>
                </div>
              </div>
            </div>

            {/* Avatar & Change Photo */}
            <div className="flex flex-col items-center justify-center shrink-0 sm:pt-2 sm:pl-2">
              <div className="size-16 rounded-full bg-blue-600 text-white font-bold text-2xl flex items-center justify-center shadow-lg shadow-blue-600/30 ring-4 ring-blue-600/10 overflow-hidden">
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt="Avatar"
                    className="w-full h-full object-cover object-center block"
                    style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "center" }}
                  />
                ) : (
                  avatarInitial
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handlePhotoUpload}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-3 px-3.5 py-1.5 rounded-lg border border-border/80 bg-card hover:bg-muted text-xs font-medium text-foreground transition-colors cursor-pointer"
              >
                Change Photo
              </button>
            </div>
          </div>
        </SettingsCard>

        {/* Workspace Card */}
        <SettingsCard
          icon={Building2}
          title="Workspace"
          desc="Manage your workspace details."
        >
          <div className="space-y-4">
            <SettingsInput
              label="Workspace Name"
              value={workspaceName}
              onChange={setWorkspaceName}
              placeholder="MAST Workspace"
            />
            <SettingsInput
              label="Website (optional)"
              value={website}
              onChange={setWebsite}
              placeholder="https://yourwebsite.com"
            />
          </div>
        </SettingsCard>
      </div>

      {/* ── Row 1b: Freelancer Focus & Services (Council of Critics Profile) ── */}
      <FreelancerServiceProfileCard />

      {/* ── Row 2: Discovery (Full Width) ──────────────────────────────────── */}
      <SettingsCard
        icon={Globe2}
        title="Discovery"
        desc="Set default regions for lead discovery."
      >
        <div>
          <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
            Default Regions
          </span>
          <SettingsRegionSelector
            selected={defaultRegions}
            onToggle={toggleRegion}
            onRemove={removeRegion}
          />
          <p className="text-xs text-muted-foreground mt-2">
            These regions will be pre-selected when discovering new leads.
          </p>
        </div>
      </SettingsCard>

              {/* Workspace Info Card */}
              <SettingsCard
                icon={Layers}
                title="Workspace Info"
                desc="View your workspace details."
              >
                <div className="space-y-4 py-1">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground text-xs font-medium">Workspace ID</span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-foreground font-medium">{displayWsId}</span>
                      <button
                        type="button"
                        onClick={copyWorkspaceId}
                        title="Copy workspace ID"
                        className="text-muted-foreground hover:text-foreground transition-colors p-1 rounded"
                      >
                        <Copy className="size-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground text-xs font-medium">Created Date</span>
                    <span className="text-xs font-medium text-foreground">{createdDate}</span>
                  </div>

                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground text-xs font-medium">Current Plan</span>
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                      {currentPlan}
                    </span>
                  </div>

                  {/* Opportunities Monthly */}
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground font-medium">Opportunities (Monthly)</span>
                      <div className="flex items-center gap-3">
                        <span className="font-semibold text-foreground">
                          {monthlyUsed} / {monthlyLimit}
                        </span>
                        <span className="text-muted-foreground font-medium w-8 text-right">{monthlyPct}%</span>
                      </div>
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-blue-600 rounded-full transition-all duration-300"
                        style={{ width: `${monthlyPct}%` }}
                      />
                    </div>
                  </div>

                  {/* Opportunities Daily */}
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground font-medium">Opportunities (Daily)</span>
                      <div className="flex items-center gap-3">
                        <span className="font-semibold text-foreground">
                          {dailyUsed} / {dailyLimit}
                        </span>
                        <span className="text-muted-foreground font-medium w-8 text-right">{dailyPct}%</span>
                      </div>
                    </div>
                    <div className="h-1.5 w-full bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-blue-600 rounded-full transition-all duration-300"
                        style={{ width: `${dailyPct}%` }}
                      />
                    </div>
                  </div>
                </div>
              </SettingsCard>
            </>
          )}

          {activeSection === "email" && (
            /* ── Outreach (Left) + Sender Identity (Right) ────────────────── */
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Outreach Card */}
        <SettingsCard
          icon={Mail}
          title="Outreach"
          desc="Configure your email settings for outreach."
        >
          <div>
            <h3 className="text-sm font-semibold text-foreground mb-3">
              SMTP Configuration
            </h3>

            <div className="space-y-3.5">
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <SettingsInput
                    label="SMTP Host"
                    value={smtpHost}
                    onChange={setSmtpHost}
                    placeholder="smtp.example.com"
                  />
                </div>
                <div className="col-span-1">
                  <SettingsInput
                    label="Port"
                    value={smtpPort}
                    onChange={setSmtpPort}
                    placeholder="587"
                  />
                </div>
              </div>

              <SettingsInput
                label="Username"
                value={smtpUser}
                onChange={setSmtpUser}
                placeholder="your-email@example.com"
              />

              <div>
                <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
                  Password
                </span>
                <div className="relative">
                  <input
                    type={showSmtpPassword ? "text" : "password"}
                    value={smtpPassword}
                    onChange={(e) => setSmtpPassword(e.target.value)}
                    placeholder={serverSmtp?.hasPassword ? "•••••••• saved (leave blank to keep)" : "••••••••••••"}
                    className="w-full bg-background border border-border/80 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none px-3.5 py-2.5 pr-10 rounded-xl text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSmtpPassword(!showSmtpPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors p-1"
                  >
                    {showSmtpPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </div>

              {/* Use SSL/TLS Toggle */}
              <div className="pt-1">
                <div className="flex items-center gap-3">
                  <SettingsSwitch
                    checked={smtpEncryption !== "None"}
                    onChange={(checked) => setSmtpEncryption(checked ? "TLS" : "None")}
                  />
                  <span className="text-sm font-medium text-foreground">Use SSL/TLS</span>
                </div>
                <p className="text-xs text-muted-foreground mt-1.5">
                  Used for sending emails directly from your own SMTP server.
                </p>
              </div>

              {/* Test Connection Action */}
              <div className="flex items-center gap-4 pt-2">
                <button
                  type="button"
                  disabled={smtpDisplayStatus === "testing" || smtpDisplayStatus === "loading"}
                  onClick={handleTestConnection}
                  className="px-4 py-2 rounded-xl bg-card border border-border/80 hover:bg-muted text-foreground text-xs font-semibold disabled:opacity-50 transition-colors shadow-sm cursor-pointer"
                >
                  {smtpDisplayStatus === "testing" ? "Testing..." : "Test Connection"}
                </button>

                {serverSmtp?.configured && (
                  <button
                    type="button"
                    disabled={deleteSmtp.isPending || testSmtp.isPending}
                    onClick={handleDisconnectSmtp}
                    className="px-3 py-2 rounded-xl text-xs font-semibold text-destructive hover:bg-destructive/10 disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    {deleteSmtp.isPending ? "Removing..." : "Disconnect"}
                  </button>
                )}

                {smtpDisplayStatus === "loading" && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <span className="size-2 rounded-full bg-muted-foreground/60 animate-pulse shrink-0" />
                    <span>Loading saved status...</span>
                  </div>
                )}
                {smtpDisplayStatus === "testing" && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-blue-400">
                    <span className="size-2 rounded-full bg-blue-400 animate-pulse shrink-0" />
                    <span>Testing...</span>
                  </div>
                )}
                {smtpDisplayStatus === "connected" && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                    <span className="size-2 rounded-full bg-emerald-400 shrink-0" />
                    <span>
                      Connected
                      {serverSmtp?.lastTestedAt
                        ? ` · last tested ${new Date(serverSmtp.lastTestedAt).toLocaleString()}`
                        : ""}
                    </span>
                  </div>
                )}
                {smtpDisplayStatus === "failed" && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-destructive">
                    <span className="size-2 rounded-full bg-destructive shrink-0" />
                    <span>
                      Connection failed
                      {serverSmtp?.lastTestedAt
                        ? ` · ${new Date(serverSmtp.lastTestedAt).toLocaleString()}`
                        : ""}
                    </span>
                  </div>
                )}
                {smtpDisplayStatus === "unsaved" && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-amber-400">
                    <span className="size-2 rounded-full bg-amber-400 shrink-0" />
                    <span>Unsaved changes — test required</span>
                  </div>
                )}
                {(smtpDisplayStatus === "untested" || smtpDisplayStatus === "not_configured") && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-amber-400">
                    <span className="size-2 rounded-full bg-amber-400 shrink-0" />
                    <span>{smtpDisplayStatus === "untested" ? "Not tested" : "Not configured"}</span>
                  </div>
                )}
                {smtpDisplayStatus === "load_error" && (
                  <div className="flex items-center gap-1.5 text-xs font-medium text-destructive">
                    <span className="size-2 rounded-full bg-destructive shrink-0" />
                    <span>Could not load saved SMTP status</span>
                  </div>
                )}
              </div>

              {smtpDisplayStatus === "load_error" && (
                <p className="text-[11px] text-destructive whitespace-pre-wrap leading-relaxed">
                  {(smtpQuery.error as Error | null)?.message || "Could not load your SMTP settings."}{" "}
                  <button type="button" className="underline cursor-pointer" onClick={() => smtpQuery.refetch()}>
                    Retry
                  </button>
                </p>
              )}
              {serverSmtp && !serverSmtp.encryptionConfigured && (
                <p className="text-[11px] text-destructive leading-relaxed">
                  Secure SMTP storage is not configured on the server. An administrator must set the
                  SMTP_CREDENTIALS_KEY environment variable before SMTP can be saved or tested.
                </p>
              )}
              {smtpDisplayStatus === "failed" && serverSmtp?.lastTestError && (
                <p className="text-[11px] text-destructive whitespace-pre-wrap leading-relaxed">
                  Error: {serverSmtp.lastTestError}
                </p>
              )}
              {smtpError && smtpDisplayStatus !== "failed" && (
                <p className="text-[11px] text-destructive whitespace-pre-wrap leading-relaxed">
                  Error: {smtpError}
                </p>
              )}
            </div>
          </div>
        </SettingsCard>

        {/* Sender Identity Card */}
        <SettingsCard
          icon={Mail}
          title="Sender Identity"
          desc="Set your default sender information."
        >
          <div className="space-y-4">
            <SettingsInput
              label="From Name"
              value={senderName}
              onChange={setSenderName}
              placeholder="Beboo"
            />

            {isSmtpConfigured ? (
              <div>
                <span className="block text-xs font-semibold text-muted-foreground mb-1.5 flex items-center justify-between">
                  <span>From Email</span>
                  <span className="text-[10px] text-muted-foreground font-normal flex items-center gap-1">
                    <Lock className="size-3" /> Auto-populated from SMTP
                  </span>
                </span>
                <input
                  value={smtpUser}
                  disabled
                  readOnly
                  placeholder="Configured via SMTP"
                  className="w-full bg-background border border-border/80 px-3.5 py-2.5 rounded-xl text-sm text-muted-foreground cursor-not-allowed select-all"
                />
              </div>
            ) : (
              <SettingsInput
                label="From Email"
                value={senderEmail}
                onChange={setSenderEmail}
                placeholder="your-email@example.com"
              />
            )}

            <SettingsInput
              label="Reply To (optional)"
              value={replyTo}
              onChange={setReplyTo}
              placeholder="reply@example.com"
            />

            <div>
              <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
                Signature (optional)
              </span>
              <textarea
                value={signature}
                onChange={(e) => setSignature(e.target.value)}
                rows={3}
                className="w-full bg-background border border-border/80 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none px-3.5 py-2.5 rounded-xl text-sm resize-none"
                placeholder="Best regards,&#10;Beboo"
              />
              <p className="text-xs text-muted-foreground mt-1">
                This signature will be dynamically used in your outreach emails.
              </p>
            </div>
          </div>
        </SettingsCard>
      </div>
          )}

          {activeSection === "replies" && (
            <ReplyObservationCard
              smtpHost={smtpHost}
              smtpUser={smtpUser}
              smtpPassword={smtpPassword}
              smtpHasSavedPassword={Boolean(serverSmtp?.hasPassword)}
            />
          )}

          {activeSection === "playbooks" && <OutreachPlaybooksCard />}

          {activeSection === "booking" && <BookingSyncCard />}

          {activeSection === "safety" && (
            <SafetyDeliverabilityCard defaultSenderEmail={senderEmail || smtpUser} />
          )}

          {activeSection === "notifications" && (
            <SettingsCard
              icon={Bell}
              title="Notifications"
              desc="Choose what notifications you want to receive."
            >
              <div className="divide-y divide-border/40 -my-1">
                <NotificationRow
                  label="New Leads Available"
                  desc="When new leads are discovered or imported into your workspace."
                  checked={notifyNewLeads}
                  onChange={setNotifyNewLeads}
                />
                <NotificationRow
                  label="Credit Limit Reached"
                  desc="When your monthly or daily credit allowance is depleted."
                  checked={notifyCreditLimit}
                  onChange={setNotifyCreditLimit}
                />
                <NotificationRow
                  label="Daily Credits Reset"
                  desc="When your daily opportunity allowance resets."
                  checked={notifyCreditsReset}
                  onChange={setNotifyCreditsReset}
                />
                <NotificationRow
                  label="Plan Changes"
                  desc="Updates regarding your subscription tier or quota changes."
                  checked={notifyPlanChanges}
                  onChange={setNotifyPlanChanges}
                />
                <NotificationRow
                  label="Billing Updates"
                  desc="Invoices, payment receipts, and billing notifications."
                  checked={notifyBilling}
                  onChange={setNotifyBilling}
                />
                <NotificationRow
                  label="System Announcements"
                  desc="Platform updates, maintenance, and major feature releases."
                  checked={notifyAnnouncements}
                  onChange={setNotifyAnnouncements}
                />
                <NotificationRow
                  label="Outreach Replies"
                  desc="Real-time alerts when leads reply via Email or Instagram."
                  checked={notifyOutreachReplies}
                  onChange={setNotifyOutreachReplies}
                />
              </div>
            </SettingsCard>
          )}

          {activeSection === "team" && <TeamSeatsCard />}

          {activeSection === "danger" && (
            <div className="space-y-6">
              {/* Pause / Enable Workspace Card */}
              <div className="border border-border/60 bg-card rounded-2xl p-6 shadow-sm">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start sm:items-center gap-3">
                    <div className="size-10 rounded-xl bg-orange-500/10 border border-orange-500/20 text-orange-400 grid place-items-center shrink-0">
                      <Power className="size-5" />
                    </div>
                    <div>
                      <h2 className="text-base font-bold text-foreground">
                        {auth?.user?.workspaceStatus === "disabled" ? "Enable Workspace" : "Pause Workspace"}
                      </h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {auth?.user?.workspaceStatus === "disabled"
                          ? "Resume your workspace and restore access for you and your team."
                          : "Temporarily pause your workspace without deleting any leads or data."}
                      </p>
                    </div>
                  </div>

                  <div className="self-end sm:self-auto shrink-0">
                    {auth?.user?.workspaceStatus === "disabled" ? (
                      <button
                        type="button"
                        disabled={enablingWorkspace}
                        onClick={handleEnableWorkspace}
                        className="px-4 py-2 rounded-xl border border-brand/40 text-brand text-xs font-semibold hover:bg-brand/10 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Check className="size-3.5" />
                        {enablingWorkspace ? "Enabling..." : "Enable Workspace"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setShowDisableModal(true)}
                        className="px-4 py-2 rounded-xl border border-border/80 bg-background hover:bg-muted text-xs font-semibold text-foreground transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Power className="size-3.5 text-orange-400" />
                        Pause Workspace
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Delete Workspace Card */}
              <div className="border border-destructive/25 bg-card rounded-2xl p-6 shadow-sm">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start sm:items-center gap-3">
                    <div className="size-10 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive grid place-items-center shrink-0">
                      <Trash2 className="size-5" />
                    </div>
                    <div>
                      <h2 className="text-base font-bold text-destructive">Delete Workspace</h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Permanently delete your workspace, leads, and all associated data. This cannot be undone.
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowDeleteModal(true)}
                    className="px-4 py-2 rounded-xl border border-destructive/40 text-destructive text-xs font-semibold hover:bg-destructive/10 transition-colors inline-flex items-center gap-2 self-end sm:self-auto shrink-0 cursor-pointer"
                  >
                    <Trash2 className="size-3.5" />
                    Delete Workspace
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── CRITICAL SAVE BEHAVIOR: Sticky Floating Save / Discard Bar ──────── */}
      {isDirty && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-xl bg-card/95 border border-border shadow-2xl backdrop-blur-xl rounded-2xl px-5 py-3.5 flex items-center justify-between gap-4 transition-all duration-200 animate-in fade-in slide-in-from-bottom-5">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={save}
              disabled={saveSettings.isPending}
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold shadow-lg shadow-blue-600/25 transition-all inline-flex items-center gap-2 active:scale-95 disabled:opacity-50 cursor-pointer"
            >
              <Save className="size-4" />
              {saveSettings.isPending ? "Saving..." : "Save Settings"}
            </button>
            <button
              type="button"
              onClick={discard}
              disabled={saveSettings.isPending}
              className="px-4 py-2 rounded-xl border border-border/80 bg-background/80 hover:bg-muted text-foreground text-sm font-medium transition-colors active:scale-95 cursor-pointer"
            >
              Discard Changes
            </button>
          </div>

          <div className="text-xs text-muted-foreground hidden sm:flex items-center gap-2">
            <span className="size-2 rounded-full bg-amber-400 animate-pulse" />
            <span>Unsaved changes</span>
          </div>
        </div>
      )}

      {/* ── Circular Crop Photo Modal ────────────────────────────────────────── */}
      {cropModalOpen && cropImageSrc && (
        <CropPhotoModal
          imageSrc={cropImageSrc}
          onClose={() => {
            setCropModalOpen(false);
            setCropImageSrc(null);
          }}
          onApply={async (croppedDataUrl) => {
            try {
              await saveSettings.mutateAsync({
                settings: {
                  avatarUrl: croppedDataUrl,
                },
              });
              setAvatarUrl(croppedDataUrl);
              queryClient.invalidateQueries({ queryKey: queryKeys.settings });
              queryClient.invalidateQueries({ queryKey: queryKeys.me });
              queryClient.invalidateQueries({ queryKey: queryKeys.account });
              setCropModalOpen(false);
              setCropImageSrc(null);
              toast.success("Profile photo updated.");
            } catch (err: any) {
              toast.error(err?.message || "Failed to update profile photo.");
            }
          }}
        />
      )}

      {/* ── Pause Modal ──────────────────────────────────────────────────────── */}
      {showDisableModal && (
        <Modal
          onClose={() => setShowDisableModal(false)}
          title="Pause Workspace?"
          icon={<Power className="size-5 text-orange-400" />}
          iconBg="bg-orange-500/10 border-orange-500/20"
        >
          <p className="text-sm text-muted-foreground">
            Your workspace will be temporarily paused. All data is preserved
            and you can re-enable it at any time.
          </p>
          <div className="mt-5 flex gap-3 justify-end">
            <button
              onClick={() => setShowDisableModal(false)}
              className="px-4 py-2 rounded-lg border border-border text-sm font-semibold hover:bg-card transition-colors"
            >
              Cancel
            </button>
            <button
              disabled={pausingWorkspace}
              onClick={handlePauseWorkspace}
              className="px-4 py-2 rounded-lg bg-orange-500 text-white text-sm font-semibold hover:bg-orange-600 transition-colors disabled:opacity-50"
            >
              {pausingWorkspace ? "Pausing..." : "Pause Workspace"}
            </button>
          </div>
        </Modal>
      )}

      {/* ── Delete Modal ─────────────────────────────────────────────────────── */}
      {showDeleteModal && (
        <Modal
          onClose={() => {
            setShowDeleteModal(false);
            setDeleteConfirm("");
            setDeleteNameConfirm("");
          }}
          title="Delete Workspace?"
          icon={<Trash2 className="size-5 text-destructive" />}
          iconBg="bg-destructive/10 border-destructive/20"
        >
          <p className="text-sm text-muted-foreground">
            This will{" "}
            <span className="text-foreground font-semibold">
              permanently delete
            </span>{" "}
            your workspace, all leads, campaigns, and data. This action cannot
            be undone.
          </p>
          <div className="mt-4 rounded-xl border border-destructive/20 bg-destructive/5 p-3 flex items-start gap-2">
            <AlertTriangle className="size-4 text-destructive shrink-0 mt-0.5" />
            <p className="text-xs text-destructive">
              All your opportunities, relationship data, campaigns, and settings will be erased.
            </p>
          </div>
          <div className="mt-4 space-y-4">
            <div>
              <label className="block text-xs font-semibold text-muted-foreground mb-1.5">
                Type workspace name{" "}
                <span className="font-mono text-foreground font-bold">
                  {workspaceName || "My Workspace"}
                </span>{" "}
                to confirm
              </label>
              <input
                value={deleteNameConfirm}
                onChange={(e) => setDeleteNameConfirm(e.target.value)}
                placeholder={workspaceName || "My Workspace"}
                className="w-full bg-background border border-border focus:border-destructive outline-none px-3.5 py-2.5 rounded-lg text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-muted-foreground mb-1.5">
                Type{" "}
                <span className="font-mono text-foreground font-bold">
                  DELETE
                </span>{" "}
                to confirm
              </label>
              <input
                value={deleteConfirm}
                onChange={(e) => setDeleteConfirm(e.target.value)}
                placeholder="DELETE"
                className="w-full bg-background border border-border focus:border-destructive outline-none px-3.5 py-2.5 rounded-lg text-sm font-mono"
              />
            </div>
          </div>
          <div className="mt-5 flex gap-3 justify-end">
            <button
              onClick={() => {
                setShowDeleteModal(false);
                setDeleteConfirm("");
                setDeleteNameConfirm("");
              }}
              className="px-4 py-2 rounded-lg border border-border text-sm font-semibold hover:bg-card transition-colors"
            >
              Cancel
            </button>
            <button
              disabled={deleteConfirm !== "DELETE" || deleteNameConfirm !== (workspaceName || "My Workspace") || deletingWorkspace}
              onClick={handleDeleteWorkspace}
              className="px-4 py-2 rounded-lg bg-destructive text-destructive-foreground text-sm font-semibold hover:bg-destructive/90 transition-colors disabled:opacity-45"
            >
              {deletingWorkspace ? "Deleting..." : "Delete Workspace"}
            </button>
          </div>
        </Modal>
      )}

      {/* ── Change Password Modal ────────────────────────────────────────────── */}
      {showPasswordModal && (
        <Modal
          onClose={() => {
            setShowPasswordModal(false);
            setNewPassword("");
            setConfirmNewPassword("");
            setShowNewPassword(false);
            setShowConfirmNewPassword(false);
            setPasswordError("");
          }}
          title="Change Password"
          icon={<Lock className="size-5 text-blue-500" />}
          iconBg="bg-blue-500/10 border-blue-500/20"
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setPasswordError("");

              if (newPassword.length < 8) {
                setPasswordError("Password must be at least 8 characters long.");
                return;
              }

              if (newPassword !== confirmNewPassword) {
                setPasswordError("Passwords do not match.");
                return;
              }

              setPasswordLoading(true);

              try {
                const { error: updateErr } = await supabase!.auth.updateUser({
                  password: newPassword,
                });

                if (updateErr) throw updateErr;

                toast.success("Password updated successfully");
                setShowPasswordModal(false);
                setNewPassword("");
                setConfirmNewPassword("");
              } catch (err) {
                setPasswordError(
                  err instanceof Error ? err.message : "Failed to update password."
                );
              } finally {
                setPasswordLoading(false);
              }
            }}
            className="space-y-4"
          >
            <label className="block">
              <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
                New password
              </span>
              <div className="relative">
                <input
                  type={showNewPassword ? "text" : "password"}
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full bg-background border border-border focus:border-blue-500 outline-none pl-3.5 pr-10 py-2.5 rounded-lg text-sm"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPassword(!showNewPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors focus:outline-none"
                >
                  {showNewPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </label>

            <label className="block">
              <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
                Confirm new password
              </span>
              <div className="relative">
                <input
                  type={showConfirmNewPassword ? "text" : "password"}
                  required
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full bg-background border border-border focus:border-blue-500 outline-none pl-3.5 pr-10 py-2.5 rounded-lg text-sm"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmNewPassword(!showConfirmNewPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors focus:outline-none"
                >
                  {showConfirmNewPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </label>

            {passwordError && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {passwordError}
              </div>
            )}

            <div className="mt-5 flex gap-3 justify-end">
              <button
                type="button"
                onClick={() => {
                  setShowPasswordModal(false);
                  setNewPassword("");
                  setConfirmNewPassword("");
                  setPasswordError("");
                }}
                className="px-4 py-2 rounded-lg border border-border text-sm font-semibold hover:bg-card transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={passwordLoading}
                className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-500 transition-colors disabled:opacity-60"
              >
                {passwordLoading ? "Updating..." : "Update Password"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function SettingsCard({
  icon: Icon,
  title,
  desc,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  desc: string;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-card border border-border/80 rounded-2xl p-6 shadow-sm">
      <div className="flex items-center gap-3.5 mb-5">
        <div className="size-10 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-400 grid place-items-center shrink-0">
          <Icon className="size-5" />
        </div>
        <div>
          <h2 className="font-bold text-base text-foreground tracking-tight">{title}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">{desc}</p>
        </div>
      </div>
      {children}
    </div>
  );
}

function SettingsInput({
  label,
  value,
  onChange,
  disabled,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="block text-xs font-semibold text-muted-foreground mb-1.5">
        {label}
      </span>
      <input
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-background border border-border/80 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none px-3.5 py-2.5 rounded-xl text-sm disabled:opacity-60 transition-colors"
      />
    </label>
  );
}

function SettingsSwitch({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={cn(
        "relative shrink-0 inline-flex h-6 w-11 items-center rounded-full transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500/40 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
        checked ? "bg-blue-600" : "bg-zinc-800"
      )}
    >
      <span
        className={cn(
          "inline-block size-5 rounded-full bg-white shadow-sm transition-transform duration-200 ease-in-out pointer-events-none",
          checked ? "translate-x-5" : "translate-x-0.5"
        )}
      />
    </button>
  );
}

function NotificationRow({
  label,
  desc,
  checked,
  onChange,
  comingSoon,
  disabled,
}: {
  label: string;
  desc: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  comingSoon?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className={cn("flex items-center justify-between py-3 gap-4", disabled && "opacity-60")}>
      <div className="min-w-0 pr-2">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium text-foreground">{label}</p>
          {comingSoon && (
            <span className="text-[9px] font-bold uppercase tracking-wider bg-muted-foreground/15 text-muted-foreground px-1.5 py-0.5 rounded border border-muted-foreground/20">
              Soon
            </span>
          )}
        </div>
        <p className="text-xs text-muted-foreground mt-0.5">{desc}</p>
      </div>
      <SettingsSwitch checked={checked} onChange={onChange} disabled={disabled} />
    </div>
  );
}

/**
 * Discover-identical region selector with search, flags, country list,
 * broad regions, keyboard navigation, and selected tags display.
 */
function SettingsRegionSelector({
  selected,
  onToggle,
  onRemove,
}: {
  selected: string[];
  onToggle: (r: string) => void;
  onRemove: (r: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Close on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Autofocus search on open
  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  const query = search.trim().toLowerCase();
  const matches = (r: string) => r.toLowerCase().includes(query);
  const startsWith = (r: string) => r.toLowerCase().startsWith(query);
  const countries = COUNTRY_NAMES.filter(matches).sort(
    (a, b) => Number(startsWith(b)) - Number(startsWith(a))
  );
  const broad = query ? BROAD_SCOPES.filter(matches) : [];
  const firstMatch = countries[0] ?? broad[0];

  const pick = (r: string) => {
    onToggle(r);
    setSearch("");
  };

  const close = () => {
    setOpen(false);
    setSearch("");
    triggerRef.current?.focus();
  };

  const current = selected[selected.length - 1];
  const extra = Math.max(0, selected.length - 1);

  return (
    <div ref={containerRef} className="relative w-full">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls="settings-region-listbox"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
        className={cn(
          "flex h-11 w-full cursor-pointer items-center gap-2.5 rounded-xl border bg-black/25 px-3 text-left text-[13px] font-medium text-foreground outline-none transition-colors",
          "focus-visible:ring-2 focus-visible:ring-brand/45",
          open ? "border-brand/60" : "border-white/10 hover:border-white/25"
        )}
      >
        <RegionMark name={current} />
        <span className="min-w-0 flex-1 truncate">
          {selected.length === 0 ? "Select default countries / regions..." : current}
        </span>
        {extra > 0 && <span className="shrink-0 text-xs text-muted-foreground">+{extra}</span>}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
            open && "rotate-180"
          )}
        />
      </button>

      {/* Selected tags below */}
      {selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 mt-2.5">
          {selected.map((r) => (
            <span
              key={r}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-black/30 border border-white/10 text-xs font-medium text-foreground hover:border-white/25 transition-colors"
            >
              <RegionMark name={r} small />
              <span>{r}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(r);
                }}
                className="text-muted-foreground hover:text-foreground transition-colors p-0.5 rounded cursor-pointer"
                title={`Remove ${r}`}
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Dropdown */}
      {open && (
        <div className="absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
          {/* Search at top of dropdown */}
          <div className="relative border-b border-border/60 p-2">
            <Search className="pointer-events-none absolute left-4 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={searchRef}
              type="text"
              aria-label="Search countries"
              aria-controls="settings-region-listbox"
              aria-autocomplete="list"
              placeholder="Search countries…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") close();
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (firstMatch) {
                    pick(firstMatch);
                  }
                }
              }}
              className="h-9 w-full rounded-lg border border-white/10 bg-black/25 pl-8 pr-3 text-xs outline-none transition-colors placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-brand/35 text-foreground"
            />
          </div>

          {/* Country / region list */}
          <div
            id="settings-region-listbox"
            role="listbox"
            aria-multiselectable="true"
            className="max-h-56 overflow-y-auto"
          >
            {countries.length + broad.length > 0 ? (
              <>
                {countries.map((r) => (
                  <RegionOption
                    key={r}
                    label={r}
                    selected={selected.includes(r)}
                    onPick={() => pick(r)}
                  />
                ))}
                {broad.length > 0 && (
                  <p className="border-t border-border/60 px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
                    Regions
                  </p>
                )}
                {broad.map((r) => (
                  <RegionOption
                    key={r}
                    label={r}
                    selected={selected.includes(r)}
                    onPick={() => pick(r)}
                  />
                ))}
              </>
            ) : (
              <div className="px-3 py-2.5 text-xs text-muted-foreground">
                No countries match "{search}"
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Circular profile photo cropping modal with pan & zoom like Instagram/TikTok.
 */
function CropPhotoModal({
  imageSrc,
  onClose,
  onApply,
}: {
  imageSrc: string;
  onClose: () => void;
  onApply: (croppedDataUrl: string) => Promise<void>;
}) {
  // Visual size of the circular crop window (px). Viewport is the size-72 box (288px).
  const CIRCLE_D = 220;
  const [zoom, setZoom] = useState(1); // multiplier on top of minScale, 1..3
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0, panX: 0, panY: 0 });
  const [isSaving, setIsSaving] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Scale that makes the image's shorter side equal the circle diameter,
  // derived from the ORIGINAL pixel dimensions.
  const minScale = natural ? computeMinScale(natural.w, natural.h, CIRCLE_D) : 1;
  const scale = minScale * zoom;

  const clampTo = (p: { x: number; y: number }, z: number) =>
    natural ? clampPan(p, natural.w, natural.h, minScale * z, CIRCLE_D) : p;

  const applyZoom = (z: number) => {
    const next = Math.min(3, Math.max(1, z));
    setZoom(next);
    setPan((prev) => clampTo(prev, next));
  };

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (!img.naturalWidth || !img.naturalHeight) {
      setLoadError(true);
      return;
    }
    setNatural({ w: img.naturalWidth, h: img.naturalHeight });
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  // Wheel zoom
  const handleWheel = (e: React.WheelEvent) => {
    applyZoom(Number((zoom - e.deltaY * 0.002).toFixed(3)));
  };

  // Mouse pan
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(true);
    setDragStart({ x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y });
  };

  // Touch pan
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 1) {
      const touch = e.touches[0];
      setIsDragging(true);
      setDragStart({ x: touch.clientX, y: touch.clientY, panX: pan.x, panY: pan.y });
    }
  };

  useEffect(() => {
    if (!isDragging) return;

    const handleMouseMove = (e: MouseEvent) => {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      setPan(clampTo({ x: dragStart.panX + dx, y: dragStart.panY + dy }, zoom));
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 1) {
        const touch = e.touches[0];
        const dx = touch.clientX - dragStart.x;
        const dy = touch.clientY - dragStart.y;
        setPan(clampTo({ x: dragStart.panX + dx, y: dragStart.panY + dy }, zoom));
      }
    };

    const handleEnd = () => setIsDragging(false);

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleEnd);
    window.addEventListener("touchmove", handleTouchMove);
    window.addEventListener("touchend", handleEnd);

    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleEnd);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", handleEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDragging, dragStart, zoom, natural]);

  const handleReset = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleSave = async () => {
    const img = imageRef.current;
    if (!img || !natural || !img.complete || !img.naturalWidth) {
      toast.error("Photo is still loading. Please try again.");
      return;
    }
    setIsSaving(true);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = AVATAR_OUTPUT_SIZE;
      canvas.height = AVATAR_OUTPUT_SIZE;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not get canvas context");

      // Source rectangle in ORIGINAL image pixels, from current zoom + pan.
      const { sx, sy, sSize } = computeSourceRect(
        img.naturalWidth,
        img.naturalHeight,
        scale,
        pan,
        CIRCLE_D,
      );

      // Opaque square output (JPEG has no alpha — a transparent/clipped canvas exports as black).
      // The UI rounds the avatar with CSS, so no circular clip here.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, sx, sy, sSize, sSize, 0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);

      // Sanity check: refuse to save a blank/black canvas.
      const probe = ctx.getImageData(0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE).data;
      let lit = 0;
      for (let i = 0; i < probe.length; i += 4 * 97) {
        if (probe[i] + probe[i + 1] + probe[i + 2] > 24) lit++;
      }
      if (lit === 0) throw new Error("Cropped photo came out blank. Please try a different image.");

      const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
      if (!dataUrl.startsWith("data:image/jpeg;base64,") || dataUrl.length < 500) {
        throw new Error("Failed to export cropped photo.");
      }
      await onApply(dataUrl);
    } catch (err: any) {
      toast.error(err?.message || "Failed to crop photo.");
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/75 backdrop-blur-md" onClick={onClose} />
      <div className="relative bg-card border border-border rounded-2xl p-6 w-full max-w-sm shadow-2xl space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-base text-foreground">Crop Profile Photo</h3>
          <button
            type="button"
            onClick={onClose}
            className="size-7 grid place-items-center rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* Viewport container */}
        <div
          ref={containerRef}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onTouchStart={handleTouchStart}
          className="relative size-72 mx-auto rounded-2xl overflow-hidden bg-zinc-950 flex items-center justify-center cursor-grab active:cursor-grabbing select-none border border-border/80 shadow-inner"
        >
          {/* Inner image: explicit pixel size = natural size * scale, centred, then panned */}
          <img
            ref={imageRef}
            src={imageSrc}
            alt="To crop"
            draggable={false}
            onLoad={handleImageLoad}
            onError={() => setLoadError(true)}
            className="pointer-events-none absolute max-w-none select-none"
            style={{
              left: "50%",
              top: "50%",
              width: natural ? natural.w * scale : undefined,
              height: natural ? natural.h * scale : undefined,
              transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px))`,
              visibility: natural ? "visible" : "hidden",
            }}
          />
          {loadError && (
            <p className="absolute inset-0 grid place-items-center text-xs text-red-400">
              Could not load this image.
            </p>
          )}

          {/* Circular mask overlay: darkened outer, transparent circular viewport with subtle ring */}
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background: "radial-gradient(circle 110px at center, transparent 110px, rgba(0, 0, 0, 0.72) 111px)",
            }}
          />
          {/* Subtle circle outline */}
          <div className="pointer-events-none absolute size-[220px] rounded-full border border-white/40 shadow-sm" />
        </div>

        {/* Controls: Zoom slider & Reset */}
        <div className="space-y-3 pt-1">
          <div className="flex items-center gap-3 px-1">
            <ZoomOut className="size-4 text-muted-foreground shrink-0" />
            <input
              type="range"
              min="1"
              max="3"
              step="0.05"
              value={zoom}
              onChange={(e) => applyZoom(parseFloat(e.target.value))}
              className="w-full h-1.5 bg-zinc-800 rounded-lg appearance-none cursor-pointer accent-blue-600"
            />
            <ZoomIn className="size-4 text-muted-foreground shrink-0" />
            <button
              type="button"
              onClick={handleReset}
              title="Reset position"
              className="p-1.5 rounded-lg border border-border/80 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
            >
              <RotateCcw className="size-3.5" />
            </button>
          </div>
          <p className="text-[11px] text-center text-muted-foreground">
            Drag to reposition • Scroll or slider to zoom
          </p>
        </div>

        {/* Action buttons */}
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="px-4 py-2 rounded-xl border border-border/80 bg-background hover:bg-muted text-xs font-semibold text-foreground transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving || !natural}
            className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-lg shadow-blue-600/25 transition-all inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <Check className="size-3.5" />
            {isSaving ? "Saving..." : "Apply Photo"}
          </button>
        </div>
      </div>
    </div>
  );
}

function Modal({
  title,
  icon,
  iconBg,
  children,
  onClose,
}: {
  title: string;
  icon: React.ReactNode;
  iconBg: string;
  children: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="relative bg-card border border-border rounded-2xl p-6 w-full max-w-md shadow-2xl">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div className="flex items-center gap-3">
            <div
              className={`size-9 rounded-lg border grid place-items-center shrink-0 ${iconBg}`}
            >
              {icon}
            </div>
            <h3 className="font-bold">{title}</h3>
          </div>
          <button
            onClick={onClose}
            className="size-7 grid place-items-center rounded-lg hover:bg-card border border-transparent hover:border-border transition-colors text-muted-foreground cursor-pointer"
          >
            <X className="size-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
