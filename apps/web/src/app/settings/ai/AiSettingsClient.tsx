"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleHelp,
  CloudCog,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Pencil,
  Plus,
  Save,
  Server,
  ShieldCheck,
  Trash2,
  X
} from "lucide-react";

import styles from "./settings.module.css";

type Credential = {
  id: string;
  label: string;
  provider: "openai_compatible";
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
};

type Repository = { id: string; fullName: string };
type Selection = { repositoryId: string; credentialId: string | null };
type PendingAction = "saving" | "deleting" | "assigning" | "testing" | null;

type CredentialDraft = {
  label: string;
  baseUrl: string;
  model: string;
  apiKey: string;
};

const emptyDraft: CredentialDraft = {
  label: "", baseUrl: "", model: "", apiKey: ""
};

function errorForStatus(status: number, code?: string, retryAfterSeconds?: number) {
  switch (code) {
    case "test_cooldown":
      return `Please wait ${typeof retryAfterSeconds === "number" && retryAfterSeconds >= 1 && retryAfterSeconds <= 60 ? Math.ceil(retryAfterSeconds) : 60} seconds before testing another connection.`;
    case "provider_auth_failed": return "Provider rejected this API key (401/403). Check its permissions or replace it.";
    case "provider_rate_limited": return "Your provider returned 429. Check its quota, balance or rate limits before retrying.";
    case "provider_endpoint_not_found": return "The provider did not recognize the Chat Completions endpoint (404).";
    case "provider_rejected_request": return "The endpoint rejected the small Chat Completions test request. Check model and API compatibility.";
    case "provider_timeout": return "The provider did not respond within 12 seconds.";
    case "provider_unreachable": return "Could not securely reach the provider. Check its public HTTPS hostname and availability.";
    case "unsafe_endpoint": return "Endpoint security check failed: only public HTTPS destinations are allowed.";
    case "provider_invalid_response": return "The endpoint did not return a valid non-streamed Chat Completions response.";
    case "provider_unavailable": return "The provider is temporarily unavailable or returned a server error.";
  }
  switch (status) {
    case 400: return "Check the label, HTTPS endpoint, model ID and API key format.";
    case 401: return "Your session has expired. Sign in again to manage AI settings.";
    case 403: return "The request was blocked by the origin safety check. Reload this page and try again.";
    case 404: return "This credential or repository could not be found in your account. Personal GitHub installations are currently required for repository assignment.";
    case 503: return "The server-side encryption configuration is unavailable. Ask the application administrator to check it.";
    default: return "The request could not be completed. Please try again.";
  }
}

/** Cookie stays HttpOnly; the matching-origin Next handler forwards it to the API. */
async function byokRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/byok/${path}`, {
      ...init,
      credentials: "include",
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {})
      }
    });
  } catch {
    throw new Error("Unable to contact MergeLens. Check your connection and retry.");
  }

  if (!response.ok) {
    let payload: unknown;
    try { payload = await response.json(); } catch { /* Ignore untrusted error bodies. */ }
    const error = payload && typeof payload === "object" ?
      payload as { error?: unknown; retryAfterSeconds?: unknown } : null;
    throw new Error(errorForStatus(
      response.status,
      typeof error?.error === "string" ? error.error : undefined,
      typeof error?.retryAfterSeconds === "number" ? error.retryAfterSeconds : undefined
    ));
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error("The server returned an unexpected response. Please retry.");
  }
}

function validateDraft(draft: CredentialDraft, isEditing: boolean) {
  if (!draft.label.trim() || draft.label.trim().length > 100) {
    return "Enter a label of up to 100 characters.";
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_./:\-]{0,199}$/.test(draft.model.trim())) {
    return "Enter a valid model identifier (letters, numbers, dots, slashes, underscores or hyphens).";
  }
  if ((!isEditing || draft.apiKey.length > 0) &&
      (!draft.apiKey || draft.apiKey.length > 4096 || !/^[\x21-\x7e]+$/.test(draft.apiKey))) {
    return "Enter an API key without spaces or line breaks.";
  }
  try {
    if (draft.baseUrl.length > 2048 || /[\u0000-\u0020\u007f]/.test(draft.baseUrl)) throw new Error("unsafe URL");
    const url = new URL(draft.baseUrl);
    const hostname = url.hostname.toLowerCase();
    const forbiddenSuffixes = [
      "localhost", ".localhost", ".local", ".internal", ".lan",
      ".home", ".home.arpa", ".test", ".invalid", ".example", ".onion"
    ];
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        url.search || url.hash ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname) ||
        /^\d+(?:\.\d+){3}$/.test(hostname) ||
        forbiddenSuffixes.some((suffix) => hostname.endsWith(suffix))) throw new Error("unsafe URL");
  } catch {
    return "Enter a public HTTPS base URL without a port, query string, fragment or embedded credentials.";
  }
  return null;
}

function formattedDate(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
    : "Saved";
}

export function AiSettingsClient({
  repositories,
  repositoryLoadFailed
}: {
  repositories: Repository[];
  repositoryLoadFailed: boolean;
}) {
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [credentialsLoading, setCredentialsLoading] = useState(true);
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CredentialDraft>(emptyDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [repositoryId, setRepositoryId] = useState(repositories[0]?.id ?? "");
  const [selectionId, setSelectionId] = useState("");
  const [savedSelectionId, setSavedSelectionId] = useState("");
  const [selectionLoading, setSelectionLoading] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const items = await byokRequest<Credential[]>("credentials");
        if (!Array.isArray(items)) throw new Error("The saved connection list was invalid.");
        if (!cancelled) setCredentials(items);
      } catch (error) {
        if (!cancelled) setCredentialsError(error instanceof Error ? error.message : "Could not load saved connections.");
      } finally {
        if (!cancelled) setCredentialsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!repositoryId) {
      setSelectionId("");
      setSavedSelectionId("");
      return;
    }
    let cancelled = false;
    setSelectionLoading(true);
    setSelectionError(null);
    setSelectionId("");
    setSavedSelectionId("");
    void (async () => {
      try {
        const selection = await byokRequest<Selection>(
          `repositories/${encodeURIComponent(repositoryId)}/selection`
        );
        if (!cancelled) {
          setSelectionId(selection.credentialId ?? "");
          setSavedSelectionId(selection.credentialId ?? "");
        }
      } catch (error) {
        if (!cancelled) setSelectionError(error instanceof Error ? error.message : "Could not load assignment.");
      } finally {
        if (!cancelled) setSelectionLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [repositoryId]);

  function resetForm() {
    setEditingId(null);
    setDraft({ ...emptyDraft });
    setFormError(null);
  }

  function startEdit(item: Credential) {
    setEditingId(item.id);
    setDraft({ label: item.label, baseUrl: item.baseUrl, model: item.model, apiKey: "" });
    setFormError(null);
    setNotice(null);
    setDeletingId(null);
    document.getElementById("ai-credential-label")?.focus();
  }

  async function saveCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending !== null) return;
    setFormError(null);
    setNotice(null);
    const validation = validateDraft(draft, Boolean(editingId));
    if (validation) { setFormError(validation); return; }

    setPending("saving");
    try {
      const payload = {
        label: draft.label.trim(),
        baseUrl: draft.baseUrl,
        model: draft.model.trim(),
        ...(!editingId || draft.apiKey ? { apiKey: draft.apiKey } : {})
      };
      const saved = await byokRequest<Credential>(
        editingId ? `credentials/${encodeURIComponent(editingId)}` : "credentials",
        { method: editingId ? "PUT" : "POST", body: JSON.stringify(payload) }
      );
      setCredentials((items) => editingId
        ? items.map((item) => item.id === saved.id ? saved : item)
        : [saved, ...items]);
      setNotice(editingId ? `“${saved.label}” updated.` : `“${saved.label}” saved securely.`);
      if (editingId) setTestResults((old) => {
        const next = { ...old };
        delete next[editingId];
        return next;
      });
      resetForm();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Unable to save connection.");
    } finally {
      setPending(null);
    }
  }

  async function removeCredential(id: string) {
    if (pending !== null) return;
    setPending("deleting");
    setCredentialsError(null);
    setNotice(null);
    try {
      await byokRequest<{ deleted: true }>(`credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
      setCredentials((items) => items.filter((item) => item.id !== id));
      if (editingId === id) resetForm();
      if (savedSelectionId === id) setSavedSelectionId("");
      if (selectionId === id) setSelectionId("");
      setTestResults((old) => { const next = { ...old }; delete next[id]; return next; });
      setDeletingId(null);
      setNotice("Connection deleted. Repositories using it will no longer have that BYOK key.");
    } catch (error) {
      setCredentialsError(error instanceof Error ? error.message : "Unable to delete connection.");
    } finally {
      setPending(null);
    }
  }

  async function saveSelection() {
    if (pending !== null || !repositoryId || selectionLoading || selectionError) return;
    setPending("assigning");
    setSelectionError(null);
    setNotice(null);
    try {
      const result = await byokRequest<Selection>(
        `repositories/${encodeURIComponent(repositoryId)}/selection`,
        selectionId
          ? { method: "PUT", body: JSON.stringify({ credentialId: selectionId }) }
          : { method: "DELETE" }
      );
      setSavedSelectionId(result.credentialId ?? "");
      setSelectionId(result.credentialId ?? "");
      setNotice(selectionId ? "Repository now uses the selected BYOK connection." : "Repository will use the default MergeLens AI provider.");
    } catch (error) {
      setSelectionError(error instanceof Error ? error.message : "Could not update repository.");
    } finally {
      setPending(null);
    }
  }

  async function testSavedConnection(id: string) {
    if (pending !== null) return;
    setPending("testing");
    setTestingId(id);
    setTestResults((old) => { const next = { ...old }; delete next[id]; return next; });
    try {
      const result = await byokRequest<{ status: "connected" }>(
        `credentials/${encodeURIComponent(id)}/test`,
        { method: "POST", body: "{}" }
      );
      if (result.status !== "connected") throw new Error("The provider returned an unexpected result.");
      setTestResults((old) => ({ ...old, [id]: {
        ok: true,
        message: "Connected. The endpoint accepted a synthetic Chat Completions request."
      } }));
    } catch (error) {
      setTestResults((old) => ({ ...old, [id]: {
        ok: false,
        message: error instanceof Error ? error.message : "Connection test failed."
      } }));
    } finally {
      setTestingId(null);
      setPending(null);
    }
  }

  const isEditing = editingId !== null;
  const isBusy = pending !== null;
  const currentRepository = repositories.find((repository) => repository.id === repositoryId);

  return (
    <main className={styles.shell}>
      <nav className={styles.navigation} aria-label="Breadcrumb">
        <Link href="/" className={styles.backLink}><ArrowLeft size={15} /> Dashboard</Link>
        <span className={styles.divider} aria-hidden="true">/</span>
        <span>Settings</span>
        <span className={styles.divider} aria-hidden="true">/</span>
        <strong>AI connections</strong>
      </nav>

      <header className={styles.hero}>
        <div className={styles.heroMain}>
          <div className={styles.overline}><span className={styles.overlineDot} /> WORKSPACE SETTINGS</div>
          <h1>Bring your own AI.</h1>
          <p>Connect an OpenAI-compatible model, keep credentials private, and choose which repositories use it for pull request reviews.</p>
          <div className={styles.heroDetails}>
            <span><ShieldCheck size={15} /> Encrypted on the server</span>
            <span><LockKeyhole size={15} /> Keys never shown again</span>
          </div>
        </div>
        <div className={styles.heroMark} aria-hidden="true">
          <div className={styles.markOuter}><CloudCog size={66} strokeWidth={1.25} /></div>
          <div className={styles.markCorner}><KeyRound size={20} /></div>
        </div>
      </header>

      <div className={styles.infoBar} role="note">
        <CircleHelp size={19} aria-hidden="true" />
        <p><strong>Compatibility:</strong> OpenAI Chat Completions-compatible endpoints only; native provider keys alone may not work. Your endpoint must support non-streamed chat responses.</p>
      </div>

      {notice && <div className={styles.successAlert} role="status"><CheckCircle2 size={18} />{notice}<button aria-label="Dismiss notice" onClick={() => setNotice(null)}><X size={16} /></button></div>}

      <div className={styles.editorGrid}>
        <section className={styles.panel} aria-labelledby="connections-heading">
          <div className={styles.panelHeading}>
            <div><p className={styles.sectionEyebrow}>01 / CONNECTIONS</p><h2 id="connections-heading">Saved providers</h2><p>Use one connection across multiple repositories.</p></div>
            <button type="button" className={styles.iconAction} disabled={isBusy} title="Add connection" aria-label="Add a connection" onClick={() => { resetForm(); setNotice(null); }}><Plus size={19} /></button>
          </div>
          <div className={styles.costNotice} role="note"><AlertCircle size={15} /><span><strong>Connection tests may incur a small provider charge.</strong> Testing sends one synthetic “Ping” prompt with a 16-token response cap. No repository code is sent. Run a test only when you choose.</span></div>
          <div className={styles.connectionList}>
            {credentialsLoading ? <div className={styles.loadingState} role="status"><LoaderCircle size={18} className={styles.spin} /> Loading connections…</div> : null}
            {credentialsError && <p className={styles.errorInline} role="alert"><AlertCircle size={17} /> {credentialsError}</p>}
            {!credentialsLoading && credentials.length === 0 && !credentialsError ? (
              <div className={styles.emptyState}><div className={styles.emptyIcon}><KeyRound size={22} /></div><strong>No connections yet</strong><p>Add a model endpoint and its API key to get started.</p><button type="button" className={styles.textLink} onClick={resetForm}>Create your first connection <ArrowRight size={15} /></button></div>
            ) : null}
            {credentials.map((item) => (
              <article key={item.id} className={`${styles.connectionCard} ${editingId === item.id ? styles.connectionCardActive : ""}`}>
                <div className={styles.connectionHeader}>
                  <div className={styles.providerIcon}><Server size={18} /></div>
                  <div className={styles.connectionIdentity}><strong>{item.label}</strong><span>{item.model}</span></div>
                  {editingId === item.id ? <span className={styles.editingTag}>Editing</span> : null}
                </div>
                <div className={styles.endpoint} title={item.baseUrl}>{item.baseUrl}</div>
                <div className={styles.connectionFooter}>
                  <span className={styles.secretBadge}><LockKeyhole size={13} />•••• •••• <Check size={12} /></span>
                  <span className={styles.savedDate}>{formattedDate(item.updatedAt)}</span>
                  <div className={styles.cardActions}>
                    <button type="button" className={styles.smallAction} disabled={isBusy} onClick={() => void testSavedConnection(item.id)} aria-label={`Test connection ${item.label}`}>{pending === "testing" && testingId === item.id ? <LoaderCircle size={14} className={styles.spin} /> : <CheckCircle2 size={14} />}{pending === "testing" && testingId === item.id ? "Testing…" : "Test connection"}</button>
                    <button type="button" className={styles.smallAction} disabled={isBusy} onClick={() => startEdit(item)} aria-label={`Edit ${item.label}`}><Pencil size={14} /> Edit</button>
                    <button type="button" className={styles.smallAction} disabled={isBusy} onClick={() => setDeletingId(deletingId === item.id ? null : item.id)} aria-label={`Delete ${item.label}`}><Trash2 size={14} /></button>
                  </div>
                </div>
                {testResults[item.id] && <p className={testResults[item.id]?.ok ? styles.testSuccess : styles.testError} role="status">{testResults[item.id]?.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}{testResults[item.id]?.message}</p>}
                {deletingId === item.id && (
                  <div className={styles.confirmDelete} role="group" aria-label={`Confirm deletion of ${item.label}`}>
                    <p>Delete <strong>{item.label}</strong>? This cannot be undone, and any repository using it will lose access to that connection.</p>
                    <div className={styles.inlineActions}><button type="button" disabled={isBusy} onClick={() => setDeletingId(null)}>Cancel</button><button type="button" className={styles.dangerButton} disabled={isBusy} onClick={() => void removeCredential(item.id)}>{pending === "deleting" ? "Deleting…" : "Delete connection"}</button></div>
                  </div>
                )}
              </article>
            ))}
          </div>
          <div className={styles.panelFootnote}><ShieldCheck size={15} /> Keys are masked and never returned by the API.</div>
        </section>

        <section className={styles.panel} aria-labelledby="credential-form-heading">
          <div className={styles.panelHeading}>
            <div><p className={styles.sectionEyebrow}>02 / CONFIGURATION</p><h2 id="credential-form-heading">{isEditing ? "Edit connection" : "New connection"}</h2><p>{isEditing ? "Update settings without re-entering the existing key." : "Provide the details for your model endpoint."}</p></div>
            {isEditing && <button type="button" className={styles.iconAction} aria-label="Cancel editing" disabled={isBusy} onClick={resetForm}><X size={18} /></button>}
          </div>
          <form className={styles.form} onSubmit={(event) => void saveCredential(event)} autoComplete="off">
            <div className={styles.field}>
              <label htmlFor="ai-credential-label">Connection name <span>*</span></label>
              <input id="ai-credential-label" type="text" required maxLength={100} placeholder="e.g. My OpenAI-compatible model" value={draft.label} onChange={(event) => setDraft((value) => ({ ...value, label: event.target.value }))} disabled={isBusy} autoComplete="off" />
              <small>A label only you can see.</small>
            </div>
            <div className={styles.field}>
              <label htmlFor="ai-credential-url">API base URL <span>*</span></label>
              <div className={styles.inputWithIcon}><LockKeyhole size={16} /><input id="ai-credential-url" type="url" required maxLength={2048} placeholder="https://api.example.com/v1" value={draft.baseUrl} onChange={(event) => setDraft((value) => ({ ...value, baseUrl: event.target.value }))} disabled={isBusy} spellCheck={false} autoComplete="off" /></div>
              <small>HTTPS only. Enter the base URL, not your API key or a query string.</small>
            </div>
            <div className={styles.field}>
              <label htmlFor="ai-credential-model">Model ID <span>*</span></label>
              <input id="ai-credential-model" type="text" required maxLength={200} placeholder="e.g. gpt-4.1 or provider/model" value={draft.model} onChange={(event) => setDraft((value) => ({ ...value, model: event.target.value }))} disabled={isBusy} spellCheck={false} autoComplete="off" />
              <small>Use the exact model identifier provided by your endpoint.</small>
            </div>
            <div className={styles.field}>
              <label htmlFor="ai-credential-secret">API key {isEditing ? <span className={styles.optionalLabel}>optional</span> : <span>*</span>}</label>
              <div className={styles.inputWithIcon}><KeyRound size={16} /><input id="ai-credential-secret" type="password" required={!isEditing} minLength={1} maxLength={4096} placeholder={isEditing ? "Leave blank to keep the existing key" : "Paste your API key"} value={draft.apiKey} onChange={(event) => setDraft((value) => ({ ...value, apiKey: event.target.value }))} disabled={isBusy} autoComplete="new-password" spellCheck={false} /></div>
              <small>{isEditing ? "Your saved key is not retrievable. Enter a new one only to replace it." : "Your key is sent only to the API for encrypted storage, never saved in browser storage."}</small>
            </div>
            {formError && <div className={styles.errorInline} role="alert"><AlertCircle size={17} />{formError}</div>}
            <div className={styles.formActions}><button type="submit" className={styles.primaryButton} disabled={isBusy}>{pending === "saving" ? <LoaderCircle size={17} className={styles.spin} /> : <Save size={17} />}{pending === "saving" ? "Saving…" : isEditing ? "Save changes" : "Save connection"}</button>{isEditing && <button type="button" className={styles.secondaryButton} onClick={resetForm} disabled={isBusy}>Cancel</button>}</div>
          </form>
        </section>
      </div>

      <section className={styles.assignmentPanel} aria-labelledby="repository-heading">
        <div className={styles.assignmentIntro}><div className={styles.assignmentIcon}><CloudCog size={23} /></div><div><p className={styles.sectionEyebrow}>03 / REPOSITORY ROUTING</p><h2 id="repository-heading">Choose where your model runs</h2><p>BYOK is opt-in per repository. Leave a repository on the default provider if you do not want to use a personal key.</p></div></div>
        <div className={styles.infoBar} role="note"><CircleHelp size={18} /><p><strong>Current access limitation:</strong> Repository BYOK assignment works only for repositories linked to a personal GitHub installation. Organization-owned repositories may appear in the list, but assignment is not supported yet.</p></div>
        <div className={styles.assignmentControls}>
          <div className={styles.field}><label htmlFor="ai-repository">Repository</label><div className={styles.selectWrapper}><select id="ai-repository" value={repositoryId} disabled={isBusy || repositories.length === 0} onChange={(event) => setRepositoryId(event.target.value)}>{repositories.length === 0 ? <option value="">No connected repositories</option> : repositories.map((repository) => <option key={repository.id} value={repository.id}>{repository.fullName}</option>)}</select><ChevronDown size={16} /></div></div>
          <div className={styles.field}><label htmlFor="ai-assignment">AI provider for this repository</label><div className={styles.selectWrapper}><select id="ai-assignment" value={selectionId} disabled={isBusy || selectionLoading || Boolean(selectionError) || !repositoryId || credentialsLoading} onChange={(event) => setSelectionId(event.target.value)}><option value="">MergeLens default AI</option>{credentials.map((item) => <option key={item.id} value={item.id}>{item.label} — {item.model}</option>)}{selectionId && !credentials.some((item) => item.id === selectionId) ? <option value={selectionId} disabled>Saved connection is no longer available</option> : null}</select><ChevronDown size={16} /></div></div>
          <button type="button" className={styles.primaryButton} disabled={isBusy || selectionLoading || Boolean(selectionError) || !repositoryId || credentialsLoading || selectionId === savedSelectionId || Boolean(selectionId && !credentials.some((item) => item.id === selectionId))} onClick={() => void saveSelection()}>{pending === "assigning" || selectionLoading ? <LoaderCircle size={16} className={styles.spin} /> : <Check size={17} />}{pending === "assigning" ? "Applying…" : "Apply selection"}</button>
        </div>
        {selectionError && <p className={styles.errorInline} role="alert"><AlertCircle size={17} />{selectionError}</p>}
        {repositoryLoadFailed && <p className={styles.errorInline} role="alert"><AlertCircle size={17} />Could not load repositories. Refresh the page to try again.</p>}
        {!repositoryLoadFailed && repositories.length === 0 && <p className={styles.assignmentHint}>Install or connect a personal GitHub repository to assign your AI connection.</p>}
        {currentRepository && !selectionError && !selectionLoading && <p className={styles.assignmentHint}><CheckCircle2 size={15} />{selectionId === savedSelectionId ? "Selection saved" : "Unsaved change"} for <strong>{currentRepository.fullName}</strong></p>}
      </section>

      <section className={styles.disclaimer} aria-label="Security and billing information">
        <div><ShieldCheck size={19} /><strong>Privacy first</strong><p>Your API key is encrypted on the server. Repository code and review prompts will be sent to the endpoint you configure; review that provider’s data-retention policies first.</p></div>
        <div><AlertCircle size={19} /><strong>Usage & costs</strong><p>Using a personal key may incur charges from your AI provider. MergeLens cannot control your model’s pricing, quotas or data usage.</p></div>
        <div><ExternalLink size={19} /><strong>Compatibility matters</strong><p>Only OpenAI Chat Completions-compatible HTTP endpoints are supported. A native-only Gemini, Anthropic or other provider key may need a compatible gateway.</p></div>
      </section>
      <footer className={styles.footer}><span>MergeLens / AI settings</span><Link href="/">Return to dashboard <ArrowRight size={15} /></Link></footer>
    </main>
  );
}
