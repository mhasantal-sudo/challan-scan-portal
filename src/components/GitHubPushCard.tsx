import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  FolderGit2,
  KeyRound,
  Layers,
  Loader2,
  Package,
  RefreshCw,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../utils/api.ts';
import { toBengaliDigits } from '../utils/challan.ts';

type PushMode =
  | 'split_two_parts'
  | 'full'
  | 'web_only'
  | 'zip_with_workflows';

type PushTarget =
  | 'web_only'
  | 'web_part1'
  | 'web_part2'
  | 'workflows_only'
  | 'full'
  | 'zip_with_workflows';

interface RepoItem {
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
}

interface PartsSummary {
  totalCount: number;
  totalBytes: number;
  part1Count: number;
  part1Bytes: number;
  part2Count: number;
  part2Bytes: number;
  part1Preview: string[];
  part2Preview: string[];
}

interface PushStepStatus {
  done: boolean;
  commitUrl?: string;
  fileCount?: number;
  message?: string;
}

interface GitHubPushCardProps {
  apkWorkflowYaml: string;
  extractWorkflowYaml: string;
  onNotify?: (msg: { tone: 'success' | 'error'; text: string }) => void;
}

function formatSizeKb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '০ KB';
  if (bytes >= 1024 * 1024) {
    return `${toBengaliDigits((bytes / (1024 * 1024)).toFixed(2))} MB`;
  }
  return `${toBengaliDigits(Math.max(1, Math.round(bytes / 1024)))} KB`;
}

export default function GitHubPushCard({
  apkWorkflowYaml,
  extractWorkflowYaml,
  onNotify,
}: GitHubPushCardProps) {
  const [repoInput, setRepoInput] = useState('challan-scan-portal');
  const [branch, setBranch] = useState('main');
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [commitMessage, setCommitMessage] = useState(
    'Update Challan Scan web & Android source'
  );
  const [pushMode, setPushMode] = useState<PushMode>('split_two_parts');
  const [splitWebHalf, setSplitWebHalf] = useState(false);
  const [includeExtractWorkflow, setIncludeExtractWorkflow] = useState(true);
  const [autoCreateRepo, setAutoCreateRepo] = useState(true);
  const [createPrivateRepo, setCreatePrivateRepo] = useState(false);

  const [verifying, setVerifying] = useState(false);
  const [githubUser, setGithubUser] = useState<string | null>(null);
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [partsSummary, setPartsSummary] = useState<PartsSummary | null>(null);

  const [activePush, setActivePush] = useState<string | null>(null);
  const [part1Status, setPart1Status] = useState<PushStepStatus>({ done: false });
  const [part1AStatus, setPart1AStatus] = useState<PushStepStatus>({ done: false });
  const [part1BStatus, setPart1BStatus] = useState<PushStepStatus>({ done: false });
  const [part2Status, setPart2Status] = useState<PushStepStatus>({ done: false });
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
    repoUrl?: string;
    commitUrl?: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await apiFetch('/api/github/parts-summary');
        if (!res.ok) return;
        const json = (await res.json()) as {
          success?: boolean;
          summary?: PartsSummary;
        };
        if (active && json.success && json.summary) {
          setPartsSummary(json.summary);
        }
      } catch {
        // Summary is informational only
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  function buildWorkflowPayload(forceIncludeExtract: boolean) {
    const items: Array<{ path: string; content: string }> = [
      { path: '.github/workflows/build-apk.yml', content: apkWorkflowYaml },
    ];
    if (forceIncludeExtract) {
      items.push({
        path: '.github/workflows/extract-zip.yml',
        content: extractWorkflowYaml,
      });
    }
    return items;
  }

  async function handleVerifyToken() {
    const trimmed = token.trim();
    if (!trimmed) {
      setFeedback({
        tone: 'error',
        text: 'অনুগ্রহ করে আগে GitHub Personal Access Token (PAT) বসান।',
      });
      return;
    }
    setVerifying(true);
    setFeedback(null);
    try {
      const res = await apiFetch('/api/github/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: trimmed }),
      });
      const json = (await res.json()) as {
        success?: boolean;
        login?: string;
        repos?: RepoItem[];
        message?: string;
      };
      if (!res.ok || !json.success) {
        throw new Error(json.message || 'টোকেন যাচাই করা যায়নি।');
      }
      setGithubUser(json.login || '');
      setRepos(Array.isArray(json.repos) ? json.repos : []);
      const msg = `টোকেন যাচাই হয়েছে (${json.login || 'GitHub'}) — ${toBengaliDigits(
        (json.repos || []).length
      )}টি রিপোজিটরি লোড হয়েছে।`;
      setFeedback({ tone: 'success', text: msg });
      onNotify?.({ tone: 'success', text: msg });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'GitHub টোকেন যাচাই ব্যর্থ হয়েছে।';
      setFeedback({ tone: 'error', text: msg });
      onNotify?.({ tone: 'error', text: msg });
    } finally {
      setVerifying(false);
    }
  }

  async function runSinglePush(
    target: PushTarget,
    customMessageSuffix?: string,
    overrideIncludeExtract?: boolean
  ): Promise<{
    success: boolean;
    commitUrl?: string;
    repoUrl?: string;
    fileCount?: number;
    message?: string;
  }> {
    const cleanToken = token.trim();
    const cleanRepo = repoInput.trim();
    const cleanBranch = branch.trim() || 'main';
    if (!cleanToken) {
      throw new Error('প্রথমে GitHub Personal Access Token (PAT) দিন।');
    }
    if (!cleanRepo) {
      throw new Error('GitHub রিপোজিটরি নাম বা লিংক দিন।');
    }

    const baseMsg =
      commitMessage.trim() || 'Update Challan Scan web & Android source';
    const finalMsg = customMessageSuffix
      ? `${baseMsg} (${customMessageSuffix})`
      : baseMsg;

    const workflowFiles =
      target === 'workflows_only' ||
      target === 'full' ||
      target === 'zip_with_workflows'
        ? buildWorkflowPayload(
            overrideIncludeExtract ??
              (target === 'zip_with_workflows' ? true : includeExtractWorkflow)
          )
        : [];

    const res = await apiFetch('/api/github/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: cleanToken,
        repo: cleanRepo,
        branch: cleanBranch,
        commitMessage: finalMsg,
        target,
        autoCreateRepo,
        isPrivate: createPrivateRepo,
        workflowFiles,
      }),
    });

    const json = (await res.json()) as {
      success?: boolean;
      message?: string;
      commitUrl?: string;
      repoUrl?: string;
      fileCount?: number;
    };

    if (!res.ok || !json.success) {
      throw new Error(json.message || 'GitHub-এ পুশ করা যায়নি।');
    }

    return {
      success: true,
      commitUrl: json.commitUrl,
      repoUrl: json.repoUrl,
      fileCount: json.fileCount,
      message: json.message,
    };
  }

  async function handlePushTarget(target: PushTarget) {
    setActivePush(target);
    setFeedback(null);
    try {
      const suffix =
        target === 'web_part1'
          ? 'Part 1A - Web Source Half 1'
          : target === 'web_part2'
            ? 'Part 1B - Web Source Half 2'
            : target === 'web_only'
              ? 'Part 1 - Web Source'
              : target === 'workflows_only'
                ? 'Part 2 - Android APK Workflows'
                : undefined;

      const result = await runSinglePush(target, suffix);
      const stepState: PushStepStatus = {
        done: true,
        commitUrl: result.commitUrl,
        fileCount: result.fileCount,
        message: result.message,
      };
      if (target === 'web_only') setPart1Status(stepState);
      if (target === 'web_part1') setPart1AStatus(stepState);
      if (target === 'web_part2') setPart1BStatus(stepState);
      if (target === 'workflows_only') setPart2Status(stepState);
      if (target === 'full' || target === 'zip_with_workflows') {
        setPart1Status(stepState);
        setPart2Status(stepState);
      }

      const msg =
        result.message ||
        `সফলভাবে GitHub-এ ${toBengaliDigits(result.fileCount || 0)}টি ফাইল পুশ হয়েছে।`;
      setFeedback({
        tone: 'success',
        text: msg,
        repoUrl: result.repoUrl,
        commitUrl: result.commitUrl,
      });
      onNotify?.({ tone: 'success', text: msg });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'GitHub পুশ ব্যর্থ হয়েছে।';
      setFeedback({ tone: 'error', text: msg });
      onNotify?.({ tone: 'error', text: msg });
    } finally {
      setActivePush(null);
    }
  }

  async function handlePushBothPartsSequentially() {
    setActivePush('both_seq');
    setFeedback(null);
    try {
      let lastRepoUrl: string | undefined;
      let lastCommitUrl: string | undefined;
      let totalFiles = 0;

      if (splitWebHalf) {
        const r1a = await runSinglePush(
          'web_part1',
          'Part 1A - Web Source Half 1'
        );
        setPart1AStatus({
          done: true,
          commitUrl: r1a.commitUrl,
          fileCount: r1a.fileCount,
        });
        totalFiles += r1a.fileCount || 0;
        lastRepoUrl = r1a.repoUrl;

        const r1b = await runSinglePush(
          'web_part2',
          'Part 1B - Web Source Half 2'
        );
        setPart1BStatus({
          done: true,
          commitUrl: r1b.commitUrl,
          fileCount: r1b.fileCount,
        });
        setPart1Status({
          done: true,
          commitUrl: r1b.commitUrl,
          fileCount: (r1a.fileCount || 0) + (r1b.fileCount || 0),
        });
        totalFiles += r1b.fileCount || 0;
        lastRepoUrl = r1b.repoUrl || lastRepoUrl;
      } else {
        const r1 = await runSinglePush('web_only', 'Part 1 - Web Source');
        setPart1Status({
          done: true,
          commitUrl: r1.commitUrl,
          fileCount: r1.fileCount,
        });
        totalFiles += r1.fileCount || 0;
        lastRepoUrl = r1.repoUrl;
      }

      const r2 = await runSinglePush(
        'workflows_only',
        'Part 2 - Android APK Workflows'
      );
      setPart2Status({
        done: true,
        commitUrl: r2.commitUrl,
        fileCount: r2.fileCount,
      });
      totalFiles += r2.fileCount || 0;
      lastRepoUrl = r2.repoUrl || lastRepoUrl;
      lastCommitUrl = r2.commitUrl;

      const msg = `দুই ভাগে মোট ${toBengaliDigits(totalFiles)}টি ফাইল সফলভাবে GitHub-এ যোগ হয়েছে!`;
      setFeedback({
        tone: 'success',
        text: msg,
        repoUrl: lastRepoUrl,
        commitUrl: lastCommitUrl,
      });
      onNotify?.({ tone: 'success', text: msg });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'দুই ভাগে পুশ করার সময় ত্রুটি হয়েছে।';
      setFeedback({ tone: 'error', text: msg });
      onNotify?.({ tone: 'error', text: msg });
    } finally {
      setActivePush(null);
    }
  }

  const busy = activePush !== null;

  return (
    <div className="rounded-2xl border border-indigo-200 bg-gradient-to-b from-indigo-50/40 to-white p-4 sm:p-5 space-y-4">
      {/* Header */}
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-indigo-700">
          <FolderGit2 className="h-5 w-5" />
        </span>
        <div className="space-y-1">
          <h3 className="text-base font-extrabold text-slate-900 leading-snug">
            ১-ক্লিকে সরাসরি GitHub-এ কোড পুশ করুন (ZIP / Unzip ছাড়াই)
          </h3>
          <p className="text-xs text-slate-600 leading-relaxed">
            ফোন বা কম্পিউটার থেকে Unzip না করেই সম্পূর্ণ সোর্স কোড ও{' '}
            <code className="font-mono-num font-bold text-slate-800">
              .github/workflows/build-apk.yml
            </code>{' '}
            আলাদা দুই ভাগে বা একসাথে GitHub রিপোজিটরিতে আপলোড করুন।
          </p>
        </div>
      </div>

      {/* 1-click Token Link */}
      <div>
        <a
          href="https://github.com/settings/tokens/new?scopes=repo,workflow&description=Challan%20Scan%20Portal"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[42px] items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-amber-300 hover:bg-slate-800 transition-colors"
        >
          <ExternalLink className="h-4 w-4 shrink-0" />
          ১ ক্লিকে GitHub Token তৈরি করুন
        </a>
      </div>

      {/* Repo / Branch / Token / Commit Message */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1.5 block text-xs font-bold text-slate-800">
            GitHub রিপোজিটরি নাম বা লিংক
          </label>
          <input
            type="text"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="challan-scan-portal"
            className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-xs font-bold text-slate-800">
            Branch
          </label>
          <input
            type="text"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="main"
            className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:outline-none"
          />
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-bold text-slate-800">
            GitHub Personal Access Token (PAT)
          </label>
          <button
            type="button"
            disabled={verifying || !token.trim()}
            onClick={() => void handleVerifyToken()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            {verifying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <KeyRound className="h-3.5 w-3.5" />
            )}
            টোকেন যাচাই ও রিপো লোড
          </button>
        </div>

        <div className="relative">
          <input
            type={showToken ? 'text' : 'password'}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-3.5 pr-11 font-mono text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowToken((prev) => !prev)}
            aria-label={showToken ? 'টোকেন লুকান' : 'টোকেন দেখান'}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 cursor-pointer"
          >
            {showToken ? (
              <EyeOff className="h-4 w-4" />
            ) : (
              <Eye className="h-4 w-4" />
            )}
          </button>
        </div>

        <p className="text-[11px] text-slate-500">
          টোকেনটি কোথাও সেভ করা হয় না — শুধু এই মুহূর্তে GitHub-এ ফাইল পুশ করতে ব্যবহৃত হয়।
        </p>

        {repos.length > 0 && (
          <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-2.5 space-y-1.5">
            <div className="text-[11px] font-bold text-indigo-900">
              {githubUser ? `${githubUser}-এর ` : ''}রিপোজিটরি থেকে নির্বাচন করুন:
            </div>
            <select
              value={repoInput}
              onChange={(e) => {
                const picked = repos.find((r) => r.fullName === e.target.value);
                setRepoInput(e.target.value);
                if (picked?.defaultBranch) {
                  setBranch(picked.defaultBranch);
                }
              }}
              className="w-full rounded-lg border border-indigo-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-800"
            >
              <option value={repoInput}>-- বিদ্যমান রিপো বাছুন ({toBengaliDigits(repos.length)}টি) --</option>
              {repos.map((r) => (
                <option key={r.fullName} value={r.fullName}>
                  {r.fullName} ({r.private ? 'Private' : 'Public'} · {r.defaultBranch})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div>
        <label className="mb-1.5 block text-xs font-bold text-slate-800">
          কমিট বার্তা (Commit Message)
        </label>
        <input
          type="text"
          value={commitMessage}
          onChange={(e) => setCommitMessage(e.target.value)}
          className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 focus:border-indigo-500 focus:outline-none"
        />
      </div>

      {/* Mode Selection */}
      <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
        <div className="text-xs font-extrabold text-slate-800">
          পুশ করার ধরন বেছে নিন:
        </div>

        <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
          <input
            type="radio"
            name="ghPushMode"
            checked={pushMode === 'split_two_parts'}
            onChange={() => setPushMode('split_two_parts')}
            className="mt-0.5 h-4 w-4 accent-indigo-600"
          />
          <span>
            দুই ভাগে ভাগ করে পুশ করুন (প্রস্তাবিত) — ভাগ ১: ওয়েব সোর্স কোড, ভাগ ২: Android APK ওয়ার্কফ্লো
          </span>
        </label>

        <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
          <input
            type="radio"
            name="ghPushMode"
            checked={pushMode === 'full'}
            onChange={() => setPushMode('full')}
            className="mt-0.5 h-4 w-4 accent-indigo-600"
          />
          <span>সম্পূর্ণ কোড + Android APK ওয়ার্কফ্লো (একসাথে)</span>
        </label>

        <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
          <input
            type="radio"
            name="ghPushMode"
            checked={pushMode === 'web_only'}
            onChange={() => setPushMode('web_only')}
            className="mt-0.5 h-4 w-4 accent-indigo-600"
          />
          <span>শুধু ওয়েব সোর্স কোড</span>
        </label>

        <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
          <input
            type="radio"
            name="ghPushMode"
            checked={pushMode === 'zip_with_workflows'}
            onChange={() => setPushMode('zip_with_workflows')}
            className="mt-0.5 h-4 w-4 accent-indigo-600"
          />
          <span>সোর্স ZIP ফাইল + Extract ও APK ওয়ার্কফ্লো</span>
        </label>

        <div className="mt-2 border-t border-slate-200 pt-2.5 space-y-2">
          <label className="flex items-center gap-2 text-xs font-bold text-slate-800 cursor-pointer">
            <input
              type="checkbox"
              checked={autoCreateRepo}
              onChange={(e) => setAutoCreateRepo(e.target.checked)}
              className="h-4 w-4 rounded accent-indigo-600"
            />
            <span>রিপোজিটরি না থাকলে স্বয়ংক্রিয়ভাবে তৈরি করুন</span>
          </label>

          {autoCreateRepo && (
            <label className="ml-6 flex items-center gap-2 text-[11px] font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={createPrivateRepo}
                onChange={(e) => setCreatePrivateRepo(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-indigo-600"
              />
              <span>প্রাইভেট রিপোজিটরি হিসেবে তৈরি করুন</span>
            </label>
          )}
        </div>
      </div>

      {/* Two-Part Split Panel */}
      {pushMode === 'split_two_parts' && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {/* Part 1 */}
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 ${
                part1Status.done
                  ? 'border-emerald-300 bg-emerald-50/50'
                  : 'border-slate-200 bg-white'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-900">
                    <Layers className="h-4 w-4 text-indigo-600" />
                    ভাগ ১: ওয়েব সোর্স কোড ও কনফিগ
                  </div>
                  <p className="text-[11px] text-slate-600">
                    {partsSummary
                      ? `${toBengaliDigits(partsSummary.totalCount)}টি ফাইল (${formatSizeKb(partsSummary.totalBytes)}) · ওয়ার্কফ্লো ছাড়া`
                      : 'সব অ্যাপ ফাইল (.github/workflows ছাড়া)'}
                  </p>
                </div>
                {part1Status.done && (
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
                )}
              </div>

              <label className="flex items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={splitWebHalf}
                  onChange={(e) => setSplitWebHalf(e.target.checked)}
                  className="h-3.5 w-3.5 accent-indigo-600"
                />
                <span>বড় কোড হলে সোর্স ফাইলও ২ কিস্তিতে (১ম অর্ধেক + ২য় অর্ধেক) পুশ করুন</span>
              </label>

              {splitWebHalf ? (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePushTarget('web_part1')}
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-55 cursor-pointer"
                  >
                    {activePush === 'web_part1' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : part1AStatus.done ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" />
                    )}
                    কিস্তি ১ ({partsSummary ? toBengaliDigits(partsSummary.part1Count) : '...'})
                  </button>

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePushTarget('web_part2')}
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-indigo-700 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-800 disabled:opacity-55 cursor-pointer"
                  >
                    {activePush === 'web_part2' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : part1BStatus.done ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" />
                    )}
                    কিস্তি ২ ({partsSummary ? toBengaliDigits(partsSummary.part2Count) : '...'})
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handlePushTarget('web_only')}
                  className="inline-flex w-full min-h-[42px] items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-55 cursor-pointer"
                >
                  {activePush === 'web_only' ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : part1Status.done ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : (
                    <Upload className="h-4 w-4" />
                  )}
                  ভাগ ১ পুশ করুন (ওয়েব সোর্স)
                </button>
              )}

              {splitWebHalf && partsSummary && (
                <div className="text-[10px] text-slate-500 leading-relaxed">
                  কিস্তি ১: {toBengaliDigits(partsSummary.part1Count)}টি ({formatSizeKb(partsSummary.part1Bytes)}) ·
                  কিস্তি ২: {toBengaliDigits(partsSummary.part2Count)}টি ({formatSizeKb(partsSummary.part2Bytes)})
                </div>
              )}
            </div>

            {/* Part 2 */}
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 ${
                part2Status.done
                  ? 'border-emerald-300 bg-emerald-50/50'
                  : 'border-slate-200 bg-white'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-900">
                    <Package className="h-4 w-4 text-rose-600" />
                    ভাগ ২: Android APK ওয়ার্কফ্লো
                  </div>
                  <p className="text-[11px] text-slate-600">
                    <code className="font-mono-num">.github/workflows/build-apk.yml</code>
                    {includeExtractWorkflow && (
                      <>
                        {' '}
                        ও <code className="font-mono-num">extract-zip.yml</code>
                      </>
                    )}
                  </p>
                </div>
                {part2Status.done && (
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
                )}
              </div>

              <label className="flex items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeExtractWorkflow}
                  onChange={(e) => setIncludeExtractWorkflow(e.target.checked)}
                  className="h-3.5 w-3.5 accent-rose-600"
                />
                <span>Extract ZIP ওয়ার্কফ্লো-ও (extract-zip.yml) যোগ করুন</span>
              </label>

              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePushTarget('workflows_only')}
                className="inline-flex w-full min-h-[42px] items-center justify-center gap-2 rounded-xl bg-rose-700 px-4 py-2 text-xs font-bold text-white hover:bg-rose-800 disabled:opacity-55 cursor-pointer"
              >
                {activePush === 'workflows_only' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : part2Status.done ? (
                  <CheckCircle2 className="h-4 w-4" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                ভাগ ২ পুশ করুন (APK ওয়ার্কফ্লো)
              </button>

              <p className="text-[10px] text-slate-500">
                টোকেনে অবশ্যই <strong>workflow</strong> অনুমতি চালু থাকতে হবে।
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePushBothPartsSequentially()}
            className="inline-flex w-full min-h-[44px] items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-55 cursor-pointer"
          >
            {activePush === 'both_seq' ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            একে একে দুই ভাগ পুশ করুন (ভাগ ১ → ভাগ ২)
          </button>
        </div>
      )}

      {/* Single-shot Push Buttons for other modes */}
      {pushMode !== 'split_two_parts' && (
        <div className="space-y-2">
          {pushMode === 'web_only' && (
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={splitWebHalf}
                onChange={(e) => setSplitWebHalf(e.target.checked)}
                className="h-3.5 w-3.5 accent-indigo-600"
              />
              <span>বড় কোড হলে ২ কিস্তিতে (কিস্তি ১ ও কিস্তি ২) ভাগ করে পুশ করুন</span>
            </label>
          )}

          {pushMode === 'web_only' && splitWebHalf ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePushTarget('web_part1')}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-55 cursor-pointer"
              >
                {activePush === 'web_part1' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                কিস্তি ১ পুশ করুন ({partsSummary ? toBengaliDigits(partsSummary.part1Count) : '...'})
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePushTarget('web_part2')}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-indigo-700 px-4 py-2.5 text-xs font-bold text-white hover:bg-indigo-800 disabled:opacity-55 cursor-pointer"
              >
                {activePush === 'web_part2' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                কিস্তি ২ পুশ করুন ({partsSummary ? toBengaliDigits(partsSummary.part2Count) : '...'})
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePushTarget(pushMode)}
              className="inline-flex w-full min-h-[46px] items-center justify-center gap-2 rounded-xl bg-indigo-700 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-800 disabled:opacity-55 cursor-pointer"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4" />
              )}
              {pushMode === 'full' && 'সম্পূর্ণ কোড ও APK ওয়ার্কফ্লো পুশ করুন'}
              {pushMode === 'web_only' && 'শুধু ওয়েব সোর্স কোড পুশ করুন'}
              {pushMode === 'zip_with_workflows' &&
                'সোর্স ZIP ও ওয়ার্কফ্লো পুশ করুন'}
            </button>
          )}
        </div>
      )}

      {/* Status Feedback */}
      {feedback && (
        <div
          role="status"
          className={`rounded-xl border px-3.5 py-2.5 text-xs font-semibold space-y-1.5 ${
            feedback.tone === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-red-200 bg-red-50 text-red-900'
          }`}
        >
          <div className="flex items-start gap-2">
            {feedback.tone === 'success' && (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            )}
            <span>{feedback.text}</span>
          </div>
          {(feedback.repoUrl || feedback.commitUrl) && (
            <div className="flex flex-wrap gap-3 pl-6">
              {feedback.repoUrl && (
                <a
                  href={feedback.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 underline hover:text-emerald-700"
                >
                  রিপোজিটরি খুলুন
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
              {feedback.commitUrl && (
                <a
                  href={feedback.commitUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 underline hover:text-emerald-700"
                >
                  কমিট দেখুন
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
