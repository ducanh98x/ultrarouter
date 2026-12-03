"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Modal, { ConfirmModal } from "@/shared/components/Modal";
import Toggle from "@/shared/components/Toggle";
import { translate } from "@/i18n/runtime";
import {
  GEMINI_WEB_API_SOURCE_URL,
  isGeminiWebApiLocalImage,
} from "@/shared/constants/geminiWebApi.js";

const STATE_TONE = {
  running: "bg-green-500",
  exited: "bg-yellow-500",
  created: "bg-yellow-500",
  unhealthy: "bg-yellow-500",
  missing: "bg-red-500",
  "docker-off": "bg-text-muted",
};

function stateLabel(instance) {
  const state = instance?.container?.state || "unknown";
  if (state === "running") return translate("Running");
  if (state === "exited" || state === "created") return translate("Stopped");
  if (state === "missing") return translate("Missing");
  if (state === "docker-off") return translate("Docker off");
  return state;
}

function relativeTime(value) {
  if (!value) return "";
  const diff = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(diff)) return "";
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return translate("just now");
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

async function api(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  return data;
}

function StatusDot({ instance }) {
  const state = instance?.container?.state || "unknown";
  return <span className={`inline-block size-2 rounded-full ${STATE_TONE[state] || "bg-text-muted"}`} />;
}

function InstanceForm({ mode, initial, proxyPools, imageDefault, prefillImage, busy, onCancel, onSubmit }) {
  const [form, setForm] = useState(() => ({
    name: initial?.name || "",
    cookie: "",
    authUser: initial?.authUser || "",
    proxyPoolId: initial?.proxyPoolId || "",
    cpus: initial?.cpus ?? 1,
    memoryMB: initial?.memoryMB ?? 512,
    refreshInterval: initial?.refreshInterval ?? 1440,
    image: prefillImage || initial?.image || imageDefault || "",
  }));
  const [error, setError] = useState("");

  const httpPools = useMemo(
    () => (proxyPools || []).filter((pool) => (pool.type || "http") === "http"),
    [proxyPools]
  );
  const cookieLooksValid =
    !form.cookie.trim() ||
    (/__Secure-1PSID=/.test(form.cookie) && /__Secure-1PSIDTS=/.test(form.cookie));

  const set = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  const submit = async () => {
    setError("");
    const payload = {
      name: form.name.trim(),
      authUser: String(form.authUser || "").trim(),
      cpus: Number(form.cpus),
      memoryMB: Number(form.memoryMB),
      refreshInterval: Number(form.refreshInterval),
      image: form.image.trim(),
    };

    if (mode === "create") {
      if (!form.cookie.trim()) {
        setError(translate("Cookie is required."));
        return;
      }
      payload.cookie = form.cookie.trim();
      payload.proxyPoolId = form.proxyPoolId || null;
      try {
        await onSubmit(payload);
      } catch (submitError) {
        setError(submitError.message || translate("Save failed."));
      }
      return;
    }

    const diff = {};
    if (payload.name && payload.name !== (initial?.name || "")) diff.name = payload.name;
    if (form.cookie.trim()) diff.cookie = form.cookie.trim();
    if (payload.authUser !== (initial?.authUser || "")) diff.authUser = payload.authUser;
    if ((form.proxyPoolId || "") !== (initial?.proxyPoolId || "")) {
      diff.proxyPoolId = form.proxyPoolId || null;
    }
    if (Number(form.cpus) !== Number(initial?.cpus ?? 1)) diff.cpus = Number(form.cpus);
    if (Number(form.memoryMB) !== Number(initial?.memoryMB ?? 512)) diff.memoryMB = Number(form.memoryMB);
    if (Number(form.refreshInterval) !== Number(initial?.refreshInterval ?? 1440)) {
      diff.refreshInterval = Number(form.refreshInterval);
    }
    if (payload.image && payload.image !== (initial?.image || "")) diff.image = payload.image;
    if (Object.keys(diff).length === 0) {
      onCancel();
      return;
    }

    try {
      await onSubmit(diff);
    } catch (submitError) {
      setError(submitError.message || translate("Save failed."));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Input
        label={translate("Name")}
        value={form.name}
        onChange={(event) => set("name", event.target.value)}
        placeholder="Gemini #1"
      />

      <div className="flex flex-col gap-1.5">
        <label className="text-sm font-medium text-text-main">
          {translate("Cookie")}
          {mode === "create" && <span className="text-red-500 ml-1">*</span>}
        </label>
        <textarea
          rows={4}
          value={form.cookie}
          onChange={(event) => set("cookie", event.target.value)}
          placeholder={translate(
            "Paste the full Cookie header from a gemini.google.com batchexecute?rpcids= request"
          )}
          className="w-full rounded-[10px] border border-transparent bg-surface-2 px-3 py-2.5 text-[16px] text-text-main placeholder-text-muted/70 transition-all focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30 sm:text-sm"
        />
        {mode === "edit" && (
          <p className="text-xs text-text-muted">
            {translate("Leave empty to keep the current cookie.")}
          </p>
        )}
        {!cookieLooksValid && (
          <p className="text-xs text-red-500">
            {translate("Cookie must contain __Secure-1PSID and __Secure-1PSIDTS.")}
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Input
          label={translate("Account slot (u/N)")}
          value={form.authUser}
          onChange={(event) => set("authUser", event.target.value)}
          placeholder={translate("optional, e.g. 2")}
          hint={translate("Only when the Gemini URL contains /u/2/.")}
        />
        <div className="flex flex-col gap-1.5">
          <label className="text-sm font-medium text-text-main">{translate("Proxy")}</label>
          <select
            value={form.proxyPoolId}
            onChange={(event) => set("proxyPoolId", event.target.value)}
            className="w-full rounded-[10px] border border-transparent bg-surface-2 px-3 py-2.5 text-[16px] text-text-main transition-all focus:border-brand-500/40 focus:outline-none focus:ring-2 focus:ring-brand-500/30 sm:text-sm"
          >
            <option value="">{translate("No proxy")}</option>
            {httpPools.map((pool) => (
              <option key={pool.id} value={pool.id}>
                {pool.name || pool.proxyUrl}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Input
          label={translate("CPU")}
          type="number"
          min={0.5}
          max={8}
          step={0.5}
          value={form.cpus}
          onChange={(event) => set("cpus", event.target.value)}
        />
        <Input
          label={translate("RAM (MB)")}
          type="number"
          min={256}
          max={8192}
          step={128}
          value={form.memoryMB}
          onChange={(event) => set("memoryMB", event.target.value)}
        />
        <Input
          label={translate("Rotate interval (minutes)")}
          type="number"
          min={10}
          value={form.refreshInterval}
          onChange={(event) => set("refreshInterval", event.target.value)}
          hint={translate("Minimum 10 minutes.")}
        />
      </div>

      <Input
        label={translate("Docker image")}
        value={form.image}
        onChange={(event) => set("image", event.target.value)}
        hint={translate("Pulled only when missing; use the card button to update.")}
      />

      {error && <p className="text-xs text-red-500 break-words">{error}</p>}

      <div className="flex justify-end gap-2 pt-2">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          {translate("Cancel")}
        </Button>
        <Button onClick={submit} loading={busy}>
          {mode === "create" ? translate("Create instance") : translate("Save")}
        </Button>
      </div>
    </div>
  );
}

export default function GeminiWebApiCard({
  proxyPools = [],
  onChanged,
  providerStrategy = null,
  providerStickyLimit = "1",
  onRoundRobinToggle,
  onStickyLimitChange,
}) {
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState(null);
  const [instances, setInstances] = useState([]);
  const [orphans, setOrphans] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editTarget, setEditTarget] = useState(null);
  const [logsTarget, setLogsTarget] = useState(null);
  const [logs, setLogs] = useState({ loading: false, text: "", error: "" });
  const [testResults, setTestResults] = useState({});
  const [confirmState, setConfirmState] = useState(null);
  const [builtTag, setBuiltTag] = useState("");
  // Tag produced by the last build. Used once to prefill the next edit form,
  // then cleared so a later unrelated edit does not silently pin the image.
  const [pendingImageTag, setPendingImageTag] = useState("");
  const [editPrefill, setEditPrefill] = useState("");

  const load = useCallback(async () => {
    try {
      setError("");
      const [statusData, instanceData] = await Promise.all([
        api("/api/gemini-web-api/status"),
        api("/api/gemini-web-api/instances"),
      ]);
      setStatus(statusData);
      setInstances(instanceData.instances || []);
      setOrphans(instanceData.orphans || []);
    } catch (loadError) {
      setError(loadError.message || translate("Failed to load Gemini Web API status."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const afterChange = async (message) => {
    setNotice(message || "");
    await load();
    await onChanged?.();
  };

  const runAction = async (key, action, successMessage) => {
    setBusy(key);
    setError("");
    try {
      await action();
      await afterChange(successMessage);
    } catch (actionError) {
      setError(actionError.message || translate("Action failed."));
    } finally {
      setBusy("");
    }
  };

  const runInstall = () =>
    runAction(
      "install",
      async () => {
        const result = await api("/api/gemini-web-api/install-docker", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dryRun: false }),
        });
        if (result.supported === false) {
          if (result.url) window.open(result.url, "_blank", "noopener,noreferrer");
          throw new Error(result.message || translate("Automatic Docker install is Linux-only."));
        }
        if (result.needsRoot) {
          throw new Error(result.message || translate("Docker install needs root."));
        }
        if (!result.ok) {
          throw new Error((result.stderr || result.stdout || "").trim().slice(-400) || translate("Install failed."));
        }
      },
      translate("Docker install finished.")
    );

  const handleInstall = () => {
    setConfirmState({
      title: translate("Install Docker"),
      message: translate("This runs the official Docker install script on this host. Continue?"),
      confirmText: translate("Install"),
      variant: "primary",
      onConfirm: async () => {
        setConfirmState(null);
        await runInstall();
      },
    });
  };

  const handlePull = () =>
    runAction(
      "pull",
      async () => {
        const result = await api("/api/gemini-web-api/image/pull", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!result.ok) throw new Error(result.output || translate("Image pull failed."));
      },
      translate("Image is ready.")
    );

  const handleBuild = () =>
    runAction(
      "build",
      async () => {
        const result = await api("/api/gemini-web-api/image/build", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!result.ok) throw new Error(result.output || translate("Image build failed."));
        setBuiltTag(result.tag || "");
        setPendingImageTag(result.tag || "");
      },
      translate("Image built from vendored source.")
    );

  const handleCreate = async (payload) => {
    setBusy("create");
    try {
      await api("/api/gemini-web-api/instances", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      setShowAdd(false);
      await afterChange(translate("Instance created."));
    } finally {
      setBusy("");
    }
  };

  const handleEdit = async (id, payload) => {
    setBusy("edit");
    try {
      await api(`/api/gemini-web-api/instances/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      setEditTarget(null);
      await afterChange(translate("Instance updated."));
    } finally {
      setBusy("");
    }
  };

  // Prefill the edit form with the freshly built tag, exactly once. The tag is
  // consumed when the modal opens; saving is still a separate explicit action.
  const openEdit = (instance) => {
    setEditPrefill(pendingImageTag);
    setPendingImageTag("");
    setEditTarget(instance);
  };

  const handleToggle = (instance, next) =>
    runAction(`toggle-${instance.id}`, async () => {
      await api(`/api/gemini-web-api/instances/${instance.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: next }),
      });
    });

  const handleRestart = (instance) =>
    runAction(`restart-${instance.id}`, async () => {
      await api(`/api/gemini-web-api/instances/${instance.id}/restart`, { method: "POST" });
    });

  const handleTest = (instance, deep) =>
    runAction(`test-${instance.id}`, async () => {
      const result = await api(`/api/gemini-web-api/instances/${instance.id}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deep: deep === true }),
      });
      setTestResults((prev) => ({ ...prev, [instance.id]: result }));
    });

  const handleDelete = (instance) => {
    setConfirmState({
      title: translate("Delete instance"),
      message: `${translate("Delete")} ${instance.name}? ${translate("Container and cookie volume will be removed.")}`,
      onConfirm: async () => {
        setConfirmState(null);
        await runAction(`delete-${instance.id}`, async () => {
          await api(`/api/gemini-web-api/instances/${instance.id}`, { method: "DELETE" });
        }, translate("Instance deleted."));
      },
    });
  };

  const handleCleanupOrphans = () =>
    runAction(
      "orphans",
      async () => {
        await api("/api/gemini-web-api/orphans/cleanup", { method: "POST" });
      },
      translate("Orphan containers removed.")
    );

  const openLogs = async (instance) => {
    setLogsTarget(instance);
    setLogs({ loading: true, text: "", error: "" });
    try {
      const result = await api(`/api/gemini-web-api/instances/${instance.id}/logs?tail=200`);
      setLogs({ loading: false, text: result.text || translate("No logs yet."), error: result.ok ? "" : result.error });
    } catch (logError) {
      setLogs({ loading: false, text: "", error: logError.message });
    }
  };

  const docker = status?.docker;
  const image = status?.image;
  const imageDefault = status?.config?.image || "";
  // The header action applies to the provider's default image. Mixed pools may
  // pin some instances to a local build; that is handled per instance, not by
  // flipping the whole card to Rebuild.
  const isLocalImage = isGeminiWebApiLocalImage(image?.ref || imageDefault);
  const poolName = (poolId) => (proxyPools || []).find((pool) => pool.id === poolId)?.name || "";

  return (
    <Card>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{translate("Docker instances")}</h2>
          <p className="text-sm text-text-muted">
            {translate("One container per Google account. ultrarouter creates, starts and removes them.")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" icon="refresh" onClick={load} disabled={loading || !!busy}>
            {translate("Refresh")}
          </Button>
          <Button size="sm" icon="add" onClick={() => setShowAdd(true)} disabled={!docker?.cli || !docker?.daemon}>
            {translate("Add instance")}
          </Button>
        </div>
      </div>

      {/* Round Robin — same providerStrategies setting as every other provider. */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-text-muted">{translate("Round Robin")}</span>
        <Toggle
          checked={providerStrategy === "round-robin"}
          onChange={(next) => onRoundRobinToggle?.(next)}
          size="sm"
        />
        {providerStrategy === "round-robin" && (
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-text-muted">{translate("Sticky")}:</span>
            <input
              type="number"
              min={1}
              value={providerStickyLimit}
              onChange={(event) => onStickyLimitChange?.(event.target.value)}
              placeholder="1"
              className="w-14 rounded-md border border-border bg-background px-2 py-1 text-xs focus:border-primary focus:outline-none"
            />
          </div>
        )}
      </div>

      {/* Docker / image status */}
      <div className="mb-4 flex flex-col gap-2 rounded-[10px] border border-border-subtle bg-bg px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-block size-2 rounded-full ${docker?.daemon ? "bg-green-500" : docker?.cli ? "bg-yellow-500" : "bg-red-500"}`} />
          <span className="font-medium text-text-main">Docker</span>
          <span className="text-text-muted">
            {docker?.daemon
              ? `running ${docker.serverVersion || ""}`
              : docker?.cli
                ? translate("CLI installed but the daemon is not running")
                : translate("not installed")}
          </span>
          {!docker?.cli && docker?.platform === "linux" && (
            <Button size="xs" variant="secondary" onClick={handleInstall} loading={busy === "install"}>
              {translate("Install Docker")}
            </Button>
          )}
          {!docker?.cli && docker?.platform !== "linux" && (
            <a
              className="text-brand-500 underline"
              href="https://docs.docker.com/get-docker/"
              target="_blank"
              rel="noreferrer"
            >
              {translate("Download Docker Desktop")}
            </a>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-block size-2 rounded-full ${image?.present ? "bg-green-500" : "bg-yellow-500"}`} />
          <span className="font-medium text-text-main">{translate("Image")}</span>
          <span className="text-text-muted break-all">{image?.ref || imageDefault}</span>
          {image?.present ? (
            <span className="text-text-muted">{image.digest || translate("present")}</span>
          ) : null}
          {isLocalImage ? (
            <Button size="xs" variant="secondary" onClick={handleBuild} loading={busy === "build"} disabled={!docker?.daemon}>
              {translate("Rebuild image")}
            </Button>
          ) : (
            <Button size="xs" variant={image?.present ? "ghost" : "secondary"} onClick={handlePull} loading={busy === "pull"} disabled={!docker?.daemon}>
              {translate("Update image")}
            </Button>
          )}
          {!isLocalImage && (
            <Button size="xs" variant="ghost" onClick={handleBuild} loading={busy === "build"} disabled={!docker?.daemon}>
              {translate("Build from source")}
            </Button>
          )}
          <a
            className="text-brand-500 underline"
            href={GEMINI_WEB_API_SOURCE_URL}
            target="_blank"
            rel="noreferrer"
          >
            {translate("Source (this repo)")}
          </a>
        </div>

        {docker?.error && !docker?.daemon && (
          <p className="text-red-500 break-words">{docker.error}</p>
        )}
        {image?.present && (
          <p className="text-text-muted">
            {translate("Updating the image does not restart running instances. Recreate them to apply it, then test again.")}
          </p>
        )}
        {builtTag && (
          <p className="text-text-muted break-all">
            {translate("Built image")}: <code className="rounded bg-surface-2 px-1">{builtTag}</code>{" "}
            {translate("Open Edit on an instance: the built tag is prefilled, then Save to recreate.")}
          </p>
        )}
      </div>

      {error && <p className="mb-3 text-xs text-red-500 break-words">{error}</p>}
      {notice && <p className="mb-3 text-xs text-green-600 dark:text-green-400 break-words">{notice}</p>}

      {loading ? (
        <p className="text-sm text-text-muted">{translate("Loading...")}</p>
      ) : instances.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-[10px] border border-dashed border-border-subtle px-4 py-8 text-center">
          <span className="material-symbols-outlined text-[28px] text-text-muted">dns</span>
          <p className="text-sm text-text-muted">{translate("No instances yet.")}</p>
          <Button size="sm" icon="add" onClick={() => setShowAdd(true)} disabled={!docker?.cli || !docker?.daemon}>
            {translate("Add instance")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {instances.map((instance) => {
            const test = testResults[instance.id];
            return (
              <div
                key={instance.id}
                className="flex flex-col gap-2 rounded-[10px] border border-border-subtle bg-bg px-3 py-3"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusDot instance={instance} />
                      <span className="font-medium text-text-main break-all">{instance.name}</span>
                      <span className="text-xs text-text-muted">{stateLabel(instance)}</span>
                      {instance.hostPort && (
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">
                          :{instance.hostPort}
                        </span>
                      )}
                      {instance.cookieFingerprint && (
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">
                          cookie {instance.cookieFingerprint}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-text-muted">
                      <span>CPU {instance.cpus ?? "-"}</span>
                      <span>RAM {instance.memoryMB ? `${instance.memoryMB} MB` : "-"}</span>
                      <span>{translate("Rotate")} {instance.refreshInterval ?? "-"}m</span>
                      <span>{translate("Proxy")}: {instance.proxyPoolId ? (poolName(instance.proxyPoolId) || instance.proxyPoolId) : translate("none")}</span>
                      {instance.authUser && <span>u/{instance.authUser}</span>}
                    </div>
                    {instance.errorCode && (
                      <p className="mt-1 text-xs text-red-500 break-words">
                        {instance.errorCode}
                        {instance.lastError ? ` · ${instance.lastError}` : ""}
                        {instance.lastErrorAt ? ` · ${relativeTime(instance.lastErrorAt)}` : ""}
                      </p>
                    )}
                    {test && (
                      <p className={`mt-1 text-xs break-words ${test.ok ? "text-green-600 dark:text-green-400" : "text-red-500"}`}>
                        {test.ok
                          ? `${translate("OK")} · ${translate("models")}: ${test.models?.length || 0}${test.deep ? ` · ${translate("chat OK")}` : ""}`
                          : `${test.stage || "error"}: ${test.code || ""} ${test.message || ""}`}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Toggle
                      checked={instance.isActive !== false}
                      onChange={(next) => handleToggle(instance, next)}
                      disabled={!!busy || !docker?.daemon}
                      size="sm"
                    />
                    <Button size="xs" variant="secondary" onClick={() => handleTest(instance, false)} loading={busy === `test-${instance.id}`}>
                      {translate("Test")}
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => handleTest(instance, true)} disabled={!!busy}>
                      {translate("Test chat")}
                    </Button>
                    <Button size="xs" variant="ghost" icon="restart_alt" onClick={() => handleRestart(instance)} disabled={!!busy} title={translate("Restart")} />
                    <Button size="xs" variant="ghost" icon="description" onClick={() => openLogs(instance)} disabled={!!busy} title={translate("Logs")} />
                    <Button size="xs" variant="ghost" icon="edit" onClick={() => openEdit(instance)} disabled={!!busy} title={translate("Edit")} />
                    <Button size="xs" variant="ghost" icon="delete" onClick={() => handleDelete(instance)} disabled={!!busy} title={translate("Delete")} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {orphans.length > 0 && (
        <div className="mt-4 rounded-[10px] border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs">
          <p className="font-medium text-yellow-700 dark:text-yellow-400">
            {translate("Orphan containers")} ({orphans.length})
          </p>
          <ul className="mt-1 list-disc pl-5 text-text-muted">
            {orphans.map((orphan) => (
              <li key={orphan.name}>
                {orphan.name} · {orphan.state}
              </li>
            ))}
          </ul>
          <Button
            size="xs"
            variant="secondary"
            onClick={handleCleanupOrphans}
            loading={busy === "orphans"}
            className="mt-2"
          >
            {translate("Clean up")}
          </Button>
        </div>
      )}

      <Modal
        isOpen={showAdd}
        onClose={() => setShowAdd(false)}
        title={translate("Add Gemini Web API instance")}
        size="lg"
      >
        <InstanceForm
          mode="create"
          proxyPools={proxyPools}
          imageDefault={imageDefault}
          busy={busy === "create"}
          onCancel={() => setShowAdd(false)}
          onSubmit={handleCreate}
        />
      </Modal>

      <Modal
        isOpen={!!editTarget}
        onClose={() => setEditTarget(null)}
        title={translate("Edit instance")}
        size="lg"
      >
        {editTarget && (
          <InstanceForm
            key={editTarget.id}
            mode="edit"
            initial={editTarget}
            proxyPools={proxyPools}
            imageDefault={imageDefault}
            prefillImage={editPrefill}
            busy={busy === "edit"}
            onCancel={() => setEditTarget(null)}
            onSubmit={(payload) => handleEdit(editTarget.id, payload)}
          />
        )}
      </Modal>

      <Modal
        isOpen={!!logsTarget}
        onClose={() => setLogsTarget(null)}
        title={`${translate("Logs")} · ${logsTarget?.name || ""}`}
        size="full"
      >
        {logs.loading ? (
          <p className="text-sm text-text-muted">{translate("Loading...")}</p>
        ) : logs.error ? (
          <p className="text-xs text-red-500 break-words">{logs.error}</p>
        ) : (
          <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-[10px] bg-bg p-3 text-xs text-text-main">
            {logs.text}
          </pre>
        )}
      </Modal>

      <ConfirmModal
        isOpen={!!confirmState}
        title={confirmState?.title}
        message={confirmState?.message}
        confirmText={translate("Delete")}
        cancelText={translate("Cancel")}
        variant={confirmState?.variant || "danger"}
        onClose={() => setConfirmState(null)}
        onConfirm={() => confirmState?.onConfirm?.()}
      />
    </Card>
  );
}
