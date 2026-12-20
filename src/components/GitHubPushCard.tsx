import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderGit2,
  KeyRound,
  Layers,
  Loader2,
  Package,
  Play,
  RefreshCw,
  Upload,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../utils/api.ts';
import { toBengaliDigits } from '../utils/challan.ts';
import { saveBlobFile } from '../utils/nativeExport.ts';

type PushMode =
  | 'full'
  | 'split_two_parts'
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
}

interface PushStepStatus {
  done: boolean;
  commitUrl?: string;
  fileCount?: number;
}

interface ApkRunStatus {
  id: number;
  runNumber: number;
  status: string;
  conclusion: string | null;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  branch: string;
  title: string;
  failedStep?: string;
  errorAnnotations?: string[];
}

interface ApkArtifactInfo {
  id: number;
  name: string;
  sizeInBytes: number;
  expired: boolean;
  expiresAt: string;
}

interface GitHubPushCardProps {
  apkWorkflowYaml: string;
  extractWorkflowYaml: string;
  onNotify?: (msg: { tone: 'success' | 'error'; text: string }) => void;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '০ KB';
  if (bytes >= 1024 * 1024) {
    return `${toBengaliDigits((bytes / (1024 * 1024)).toFixed(2))} MB`;
  }
  return `${toBengaliDigits(Math.max(1, Math.round(bytes / 1024)))} KB`;
}

function formatRunStatusText(run: ApkRunStatus | null, artifact: ApkArtifactInfo | null): string {
  if (!run) return 'এখনো কোনো বিল্ড স্ট্যাটাস পাওয়া যায়নি।';
  if (run.status === 'queued' || run.status === 'waiting' || run.status === 'requested') {
    return `বিল্ড #${toBengaliDigits(run.runNumber)} কিউতে আছে — একটু পর স্বয়ংক্রিয়ভাবে শুরু হবে...`;
  }
  if (run.status === 'in_progress') {
    return `বিল্ড #${toBengaliDigits(run.runNumber)} চলছে — Android APK তৈরি হচ্ছে...`;
  }
  if (run.status === 'completed') {
    if (run.conclusion === 'success') {
      return artifact
        ? `বিল্ড #${toBengaliDigits(run.runNumber)} সফল! APK ডাউনলোডের জন্য প্রস্তুত (${formatSize(artifact.sizeInBytes)})।`
        : `বিল্ড #${toBengaliDigits(run.runNumber)} সফল হয়েছে, কিন্তু APK ফাইলের মেয়াদ শেষ অথবা এখনো প্রস্তুত নয়।`;
    }
    if (run.conclusion === 'cancelled') {
      return `বিল্ড #${toBengaliDigits(run.runNumber)} বাতিল হয়েছে।`;
    }
    const stepSuffix = run.failedStep ? ` — ব্যর্থ ধাপ: ${run.failedStep}` : '';
    return `বিল্ড #${toBengaliDigits(run.runNumber)} ব্যর্থ হয়েছে (${run.conclusion || 'failure'})${stepSuffix}`;
  }
  return `বিল্ড স্ট্যাটাস: ${run.status}`;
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
  const [pushMode, setPushMode] = useState<PushMode>('full');
  const [splitWebHalf, setSplitWebHalf] = useState(false);
  const [includeExtractWorkflow, setIncludeExtractWorkflow] = useState(true);
  const [autoCreateRepo, setAutoCreateRepo] = useState(false);
  const [createPrivateRepo, setCreatePrivateRepo] = useState(false);
  const [autoTriggerBuild, setAutoTriggerBuild] = useState(true);
  const [apkServerUrl, setApkServerUrl] = useState('');

  const [verifying, setVerifying] = useState(false);
  const [githubUser, setGithubUser] = useState<string | null>(null);
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [partsSummary, setPartsSummary] = useState<PartsSummary | null>(null);

  const [activePush, setActivePush] = useState<string | null>(null);
  const [part1Status, setPart1Status] = useState<PushStepStatus>({ done: false });
  const [part1AStatus, setPart1AStatus] = useState<PushStepStatus>({ done: false });
  const [part1BStatus, setPart1BStatus] = useState<PushStepStatus>({ done: false });
  const [part2Status, setPart2Status] = useState<PushStepStatus>({ done: false });

  const [triggeringBuild, setTriggeringBuild] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [downloadingApk, setDownloadingApk] = useState(false);
  const [apkRun, setApkRun] = useState<ApkRunStatus | null>(null);
  const [apkArtifact, setApkArtifact] = useState<ApkArtifactInfo | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
    repoUrl?: string;
    commitUrl?: string;
  } | null>(null);

  const pollTimerRef = useRef<number | null>(null);

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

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
        // informational only
      }
    })();
    return () => {
      active = false;
      clearPollTimer();
    };
  }, []);

  // Poll automatically while a build is queued or in_progress
  useEffect(() => {
    clearPollTimer();
    if (
      !token.trim() ||
      !repoInput.trim() ||
      !apkRun ||
      (apkRun.status !== 'queued' &&
        apkRun.status !== 'in_progress' &&
        apkRun.status !== 'waiting' &&
        apkRun.status !== 'requested')
    ) {
      return;
    }
    pollTimerRef.current = window.setTimeout(() => {
      void handleCheckApkStatus(true);
    }, 15000);
    return clearPollTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apkRun?.id, apkRun?.status, token, repoInput, branch]);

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

  function handleUseCurrentOrigin() {
    if (typeof window !== 'undefined' && window.location?.origin) {
      setApkServerUrl(window.location.origin);
    }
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

  async function handleCheckApkStatus(silent = false) {
    const cleanToken = token.trim();
    const cleanRepo = repoInput.trim();
    if (!cleanToken || !cleanRepo) {
      if (!silent) {
        setFeedback({
          tone: 'error',
          text: 'স্ট্যাটাস দেখতে উপরে GitHub টোকেন ও রিপোজিটরির নাম দিন।',
        });
      }
      return;
    }
    if (!silent) {
      setCheckingStatus(true);
      setStatusMessage(null);
    }
    try {
      const res = await apiFetch('/api/github/apk-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: cleanToken,
          repo: cleanRepo,
          branch: branch.trim() || undefined,
        }),
      });
      const json = (await res.json()) as {
        success?: boolean;
        hasRun?: boolean;
        run?: ApkRunStatus;
        artifact?: ApkArtifactInfo | null;
        message?: string;
      };
      if (!res.ok || !json.success) {
        throw new Error(json.message || 'APK স্ট্যাটাস আনা যায়নি।');
      }
      if (!json.hasRun || !json.run) {
        setApkRun(null);
        setApkArtifact(null);
        setStatusMessage(json.message || 'এখনো কোনো APK বিল্ড চালু হয়নি।');
        return;
      }
      setApkRun(json.run);
      setApkArtifact(json.artifact || null);
      const runText = formatRunStatusText(json.run, json.artifact || null);
      setStatusMessage(runText);
      if (
        !silent &&
        json.run.status === 'completed' &&
        json.run.conclusion === 'success' &&
        json.artifact
      ) {
        onNotify?.({ tone: 'success', text: runText });
      }
    } catch (err) {
      if (!silent) {
        const msg =
          err instanceof Error ? err.message : 'APK স্ট্যাটাস যাচাই ব্যর্থ হয়েছে।';
        setFeedback({ tone: 'error', text: msg });
      }
    } finally {
      if (!silent) {
        setCheckingStatus(false);
      }
    }
  }

  async function handleTriggerBuild(silentSuccess = false): Promise<boolean> {
    const cleanToken = token.trim();
    const cleanRepo = repoInput.trim();
    if (!cleanToken || !cleanRepo) {
      setFeedback({
        tone: 'error',
        text: 'APK বিল্ড চালু করতে উপরে GitHub টোকেন ও রিপোজিটরির নাম দিন।',
      });
      return false;
    }
    setTriggeringBuild(true);
    try {
      const res = await apiFetch('/api/github/trigger-build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: cleanToken,
          repo: cleanRepo,
          branch: branch.trim() || 'main',
          apkServerUrl: apkServerUrl.trim(),
          syncAppUrl: true,
        }),
      });
      const json = (await res.json()) as {
        success?: boolean;
        message?: string;
        repoUrl?: string;
      };
      if (!res.ok || !json.success) {
        throw new Error(json.message || 'APK বিল্ড চালু করা যায়নি।');
      }
      if (!silentSuccess) {
        const msg =
          json.message || 'Android APK বিল্ড শুরু হয়েছে!';
        setFeedback({
          tone: 'success',
          text: msg,
          repoUrl: json.repoUrl,
        });
        onNotify?.({ tone: 'success', text: msg });
      }
      setStatusMessage('Android APK বিল্ড কিউতে পাঠানো হয়েছে — স্ট্যাটাস আপডেট হচ্ছে...');
      window.setTimeout(() => {
        void handleCheckApkStatus(true);
      }, 3000);
      return true;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'APK বিল্ড চালু করতে সমস্যা হয়েছে।';
      setFeedback({ tone: 'error', text: msg });
      onNotify?.({ tone: 'error', text: msg });
      return false;
    } finally {
      setTriggeringBuild(false);
    }
  }

  async function handleDownloadApk() {
    if (!apkArtifact) return;
    setDownloadingApk(true);
    setFeedback(null);
    try {
      const res = await apiFetch('/api/github/apk-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: token.trim(),
          repo: repoInput.trim(),
          artifactId: String(apkArtifact.id),
        }),
      });
      if (!res.ok) {
        let errMsg = 'APK ডাউনলোড করা যায়নি।';
        try {
          const j = (await res.json()) as { message?: string };
          if (j.message) errMsg = j.message;
        } catch {
          // keep default
        }
        throw new Error(errMsg);
      }
      const blob = await res.blob();
      await saveBlobFile(
        blob,
        'Challan-Scan-Android-APK.zip',
        'application/zip'
      );
      const msg = 'Android APK ফাইলটি ডাউনলোড শুরু হয়েছে (Challan-Scan-Android-APK.zip — unzip করে app-debug.apk ইনস্টল করুন)।';
      setFeedback({ tone: 'success', text: msg });
      onNotify?.({ tone: 'success', text: msg });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'APK ডাউনলোড ব্যর্থ হয়েছে।';
      setFeedback({ tone: 'error', text: msg });
      onNotify?.({ tone: 'error', text: msg });
    } finally {
      setDownloadingApk(false);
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
      };
      if (target === 'web_only') setPart1Status(stepState);
      if (target === 'web_part1') setPart1AStatus(stepState);
      if (target === 'web_part2') setPart1BStatus(stepState);
      if (target === 'workflows_only') setPart2Status(stepState);
      if (target === 'full' || target === 'zip_with_workflows') {
        setPart1Status(stepState);
        setPart2Status(stepState);
      }

      const canAutoBuild =
        autoTriggerBuild &&
        (target === 'full' ||
          target === 'zip_with_workflows' ||
          target === 'workflows_only');

      let buildStarted = false;
      if (canAutoBuild) {
        await new Promise((r) => window.setTimeout(r, 1500));
        buildStarted = await handleTriggerBuild(true);
      }

      const msg = buildStarted
        ? `সফলভাবে ${toBengaliDigits(result.fileCount || 0)}টি ফাইল পুশ হয়েছে এবং স্বয়ংক্রিয়ভাবে Android APK বিল্ড শুরু হয়েছে! বিল্ড শেষ হলে নিচ থেকেই সরাসরি ডাউনলোড করতে পারবেন।`
        : result.message ||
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

      let buildStarted = false;
      if (autoTriggerBuild) {
        await new Promise((r) => window.setTimeout(r, 1500));
        buildStarted = await handleTriggerBuild(true);
      }

      const msg = buildStarted
        ? `দুই ভাগে মোট ${toBengaliDigits(totalFiles)}টি ফাইল পুশ হয়েছে এবং স্বয়ংক্রিয়ভাবে Android APK বিল্ড শুরু হয়েছে!`
        : `দুই ভাগে মোট ${toBengaliDigits(totalFiles)}টি ফাইল সফলভাবে GitHub-এ যোগ হয়েছে!`;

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
  const runIsSuccess =
    apkRun?.status === 'completed' && apkRun.conclusion === 'success';
  const runIsFailed =
    apkRun?.status === 'completed' && apkRun.conclusion !== 'success';
  const runIsActive =
    apkRun &&
    (apkRun.status === 'queued' ||
      apkRun.status === 'in_progress' ||
      apkRun.status === 'waiting' ||
      apkRun.status === 'requested');

  return (
    <div className="rounded-2xl border border-indigo-200 bg-gradient-to-b from-indigo-50/40 to-white p-4 sm:p-5 space-y-4">
      {/* Header */}
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-indigo-700">
          <FolderGit2 className="h-5 w-5" />
        </span>
        <div className="space-y-1">
          <h3 className="text-base font-extrabold text-slate-900 leading-snug">
            ১-ক্লিকে সরাসরি GitHub-এ কোড পুশ করুন (ZIP / Unzip ছাড়াই)
          </h3>
          <p className="text-xs text-slate-600 leading-relaxed">
            ফোন বা কম্পিউটার থেকে Unzip না করেই সরাসরি GitHub রিপোজিটরিতে সম্পূর্ণ সোর্স কোড ও{' '}
            <code className="font-mono-num font-bold text-slate-800">
              .github/workflows/build-apk.yml
            </code>{' '}
            আপলোড করে এখান থেকেই Android APK ডাউনলোড করুন।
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

      {/* Repo / Branch */}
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

      {/* PAT */}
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
          টোকেনটি কোথাও সেভ করা হয় না — শুধু এই মুহূর্তে GitHub-এ ফাইল পুশ ও APK ডাউনলোড করতে ব্যবহৃত হয়।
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
              <option value={repoInput}>
                -- বিদ্যমান রিপো বাছুন ({toBengaliDigits(repos.length)}টি) --
              </option>
              {repos.map((r) => (
                <option key={r.fullName} value={r.fullName}>
                  {r.fullName} ({r.private ? 'Private' : 'Public'} · {r.defaultBranch})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Commit Message */}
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

      {/* Radio Mode Options */}
      <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
        <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
          <input
            type="radio"
            name="ghPushMode"
            checked={pushMode === 'full'}
            onChange={() => setPushMode('full')}
            className="mt-0.5 h-4 w-4 accent-indigo-600"
          />
          <span>সম্পূর্ণ কোড + Android APK ওয়ার্কফ্লো (সুপারিশকৃত)</span>
        </label>

        <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
          <input
            type="radio"
            name="ghPushMode"
            checked={pushMode === 'split_two_parts'}
            onChange={() => setPushMode('split_two_parts')}
            className="mt-0.5 h-4 w-4 accent-indigo-600"
          />
          <span>দুই ভাগে ভাগ করে পুশ করুন (ভাগ ১: ওয়েব সোর্স, ভাগ ২: APK ওয়ার্কফ্লো)</span>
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

        <div className="mt-2 border-t border-slate-200 pt-2.5 space-y-2.5">
          <label className="flex items-start gap-2 text-xs font-bold text-slate-800 cursor-pointer">
            <input
              type="checkbox"
              checked={autoCreateRepo}
              onChange={(e) => setAutoCreateRepo(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded accent-indigo-600"
            />
            <span>রিপোজিটরি না থাকলে স্বয়ংক্রিয়ভাবে তৈরি করো</span>
          </label>

          {autoCreateRepo && (
            <label className="ml-6 flex items-center gap-2 text-[11px] font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={createPrivateRepo}
                onChange={(e) => setCreatePrivateRepo(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-indigo-600"
              />
              <span>প্রাইভেট রিপোজিটরি হিসেবে তৈরি করো</span>
            </label>
          )}

          <label className="flex items-start gap-2 text-xs font-bold text-slate-900 cursor-pointer">
            <input
              type="checkbox"
              checked={autoTriggerBuild}
              onChange={(e) => setAutoTriggerBuild(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded accent-indigo-600"
            />
            <span>পুশের সাথে সাথেই স্বয়ংক্রিয়ভাবে Android APK বিল্ড শুরু করো</span>
          </label>
        </div>
      </div>

      {/* Optional APK Server URL */}
      <div className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-bold text-slate-800">
            APK সার্ভার URL (ঐচ্ছিক — খালি রাখলে অফলাইন/লোকাল মোড)
          </label>
          <button
            type="button"
            onClick={handleUseCurrentOrigin}
            className="text-[11px] font-bold text-indigo-700 hover:underline cursor-pointer"
          >
            বর্তমান URL বসান
          </button>
        </div>
        <input
          type="text"
          value={apkServerUrl}
          onChange={(e) => setApkServerUrl(e.target.value)}
          placeholder="https://... (ঐচ্ছিক)"
          className="w-full rounded-xl border border-slate-300 bg-slate-50/50 px-3.5 py-2.5 text-sm text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none"
        />
      </div>

      {/* Split Two Parts Panel */}
      {pushMode === 'split_two_parts' ? (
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
                      ? `${toBengaliDigits(partsSummary.totalCount)}টি ফাইল (${formatSize(partsSummary.totalBytes)}) · ওয়ার্কফ্লো ছাড়া`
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
                <span>বড় কোড হলে সোর্স ফাইলও ২ কিস্তিতে পুশ করুন</span>
              </label>

              {splitWebHalf ? (
                <div className="grid grid-cols-2 gap-2">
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
                <span>extract-zip.yml ওয়ার্কফ্লো-ও যোগ করুন</span>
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
            </div>
          </div>

          <button
            type="button"
            disabled={busy || !token.trim()}
            onClick={() => void handlePushBothPartsSequentially()}
            className="inline-flex w-full min-h-[46px] items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-55 cursor-pointer"
          >
            {activePush === 'both_seq' ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Upload className="h-4 w-4" />
            )}
            GitHub-এ কোড পুশ করুন (ভাগ ১ → ভাগ ২)
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy || !token.trim()}
          onClick={() => void handlePushTarget(pushMode)}
          className="inline-flex w-full min-h-[48px] items-center justify-center gap-2 rounded-2xl bg-indigo-500 px-5 py-3 text-sm font-bold text-white hover:bg-indigo-600 disabled:opacity-55 transition-colors cursor-pointer"
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Upload className="h-4 w-4" />
          )}
          GitHub-এ কোড পুশ করুন
        </button>
      )}

      {/* Refresh APK Build Status / Direct Download */}
      <button
        type="button"
        disabled={checkingStatus || !token.trim()}
        onClick={() => void handleCheckApkStatus(false)}
        className="inline-flex w-full min-h-[46px] items-center justify-center gap-2 rounded-2xl border border-slate-300 bg-white px-5 py-2.5 text-xs font-bold text-slate-800 hover:bg-slate-50 disabled:opacity-55 transition-colors cursor-pointer"
      >
        {checkingStatus ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <RefreshCw className="h-4 w-4" />
        )}
        APK বিল্ড স্ট্যাটাস / ডাউনলোড রিফ্রেশ
      </button>

      {/* Manual APK Build Trigger */}
      <button
        type="button"
        disabled={triggeringBuild || !token.trim()}
        onClick={() => void handleTriggerBuild(false)}
        className="inline-flex w-full min-h-[46px] items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-55 transition-colors cursor-pointer"
      >
        {triggeringBuild ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Play className="h-4 w-4" />
        )}
        ম্যানুয়ালি APK বিল্ড চালু করুন
      </button>

      {/* Live Build Status & Direct Download Card */}
      {(statusMessage || apkRun) && (
        <div
          role="status"
          className={`rounded-2xl border p-3.5 space-y-2.5 text-xs font-semibold ${
            runIsSuccess && apkArtifact
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : runIsFailed
                ? 'border-red-300 bg-red-50 text-red-900'
                : 'border-indigo-200 bg-indigo-50/70 text-indigo-900'
          }`}
        >
          <div className="flex items-start gap-2">
            {runIsActive ? (
              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-indigo-600" />
            ) : runIsSuccess ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            ) : runIsFailed ? (
              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
            ) : (
              <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
            )}
            <span>{statusMessage || formatRunStatusText(apkRun, apkArtifact)}</span>
          </div>

          {runIsSuccess && apkArtifact && (
            <button
              type="button"
              disabled={downloadingApk}
              onClick={() => void handleDownloadApk()}
              className="inline-flex w-full min-h-[44px] items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-55 cursor-pointer"
            >
              {downloadingApk ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              সরাসরি Android APK ডাউনলোড করুন ({formatSize(apkArtifact.sizeInBytes)})
            </button>
          )}

          {runIsFailed &&
            apkRun?.errorAnnotations &&
            apkRun.errorAnnotations.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-white/80 p-2 font-mono text-[10px] text-red-800 space-y-1 break-words">
                {apkRun.errorAnnotations.map((line, i) => (
                  <div key={i}>• {line}</div>
                ))}
              </div>
            )}

          {runIsFailed && apkRun?.htmlUrl && (
            <div className="pl-6">
              <a
                href={apkRun.htmlUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline hover:text-red-700"
              >
                বিস্তারিত ত্রুটি লগ দেখুন
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          )}
        </div>
      )}

      {/* General Feedback */}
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

      {/* 4 Easy Steps */}
      <div className="rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-2">
        <div className="text-xs font-extrabold text-slate-900">
          কীভাবে ব্যবহার করবেন (৪টি সহজ ধাপ):
        </div>
        <ol className="list-decimal space-y-1.5 pl-4 text-xs text-slate-700 leading-relaxed">
          <li>
            উপরের <strong>«১ ক্লিকে GitHub Token তৈরি করুন»</strong> বাটনে ট্যাপ করুন → GitHub-এ{' '}
            <strong>repo</strong> ও <strong>workflow</strong> আগে থেকেই টিক দেওয়া থাকবে → নিচে{' '}
            <strong>Generate token</strong> চেপে টোকেন কপি করুন।
          </li>
          <li>
            টোকেনটি উপরের <strong>PAT</strong> ঘরে পেস্ট করুন এবং রিপোজিটরির নাম দিন (যেমন:{' '}
            <code className="font-mono-num font-bold">challan-scan-portal</code> বা আপনার আগের{' '}
            <code className="font-mono-num font-bold">username/repo</code>)।
          </li>
          <li>
            <strong>«GitHub-এ কোড পুশ করুন»</strong> চাপুন — কোনো ZIP/Unzip ছাড়াই সব কোড পুশ হয়ে সাথে সাথেই Android APK বিল্ড শুরু হয়ে যাবে।
          </li>
          <li>
            বিল্ড শেষ হলে <strong>«APK বিল্ড স্ট্যাটাস / ডাউনলোড রিফ্রেশ»</strong> চেপে সরাসরি এই অ্যাপ থেকেই APK ডাউনলোড করে নিন — GitHub-এ ঢুকে কিছু খুঁজতে হবে না।
          </li>
        </ol>
      </div>
    </div>
  );
}
