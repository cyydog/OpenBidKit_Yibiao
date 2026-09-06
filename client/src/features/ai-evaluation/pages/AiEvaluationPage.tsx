/**
 * AI评标 (AI Bid Evaluation) Page
 * 4-step wizard: documents → framework → scoring → report
 *
 * UI pattern follows RejectionCheckPage:
 * - CSS class-based styling (feature-ai-evaluation.css)
 * - Shared UI components (UploadBoard, UploadRow, UploadFilePill, FloatingToolbar, etc.)
 * - Toast notifications, signature tracking, hydratedRef pattern
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FloatingToolbar,
  isLibreOfficeRequiredMessage,
  MarkdownFullscreenViewer,
  MarkdownRenderer,
  ProgressBar,
  ToolbarArrowLeftIcon,
  ToolbarArrowRightIcon,
  UploadBoard,
  UploadEmpty,
  UploadFilePill,
  UploadRow,
  useDocumentParseNotice,
  useToast,
} from '../../../shared/ui';
import type { FloatingToolbarGroup } from '../../../shared/ui';
import type {
  BackgroundTaskState,
  EvaluationCategory,
  EvaluationDocumentContent,
  EvaluationReport,
  EvaluationStep,
  EvaluationWorkspaceState,
  ScoringItem,
  ScoringResult,
} from '../types';
import { CATEGORY_LABELS, STATUS_LABELS } from '../types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const steps: EvaluationStep[] = ['documents', 'framework', 'scoring', 'report'];

const stepLabels: Record<EvaluationStep, string> = {
  documents: '导入文档',
  framework: '评标框架',
  scoring: '逐项评标',
  report: '评标报告',
};

const categoryOrder: EvaluationCategory[] = ['technical', 'commercial', 'qualification', 'pricing'];

const statusLabels: Record<string, string> = {
  idle: '未开始',
  running: '进行中',
  success: '已完成',
  error: '出错',
  cancelled: '已停止',
};

const verdictLabels: Record<ScoringResult['verdict'], string> = {
  '满足': '满足',
  '部分满足': '部分满足',
  '不满足': '不满足',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatContentLength(content: string) {
  const len = content.trim().length;
  if (len >= 10000) return `${(len / 10000).toFixed(1)} 万字`;
  return `${len} 字`;
}

function formatImportedAt(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function getFileBadge(document: EvaluationDocumentContent) {
  if (document.source === 'technical-plan') return '方案';
  const extension = document.fileName.split('.').pop()?.trim();
  return extension ? extension.slice(0, 4).toUpperCase() : 'DOC';
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function createDocumentSignature(document: EvaluationDocumentContent | null) {
  if (!document) return '';
  const content = document.content.trim();
  return [
    document.role,
    document.source,
    document.fileName,
    content.length,
    content.slice(0, 800),
    content.slice(-800),
  ].join('\n---yibiao-eval-signature---\n');
}

function createFrameworkSignature(items: ScoringItem[]) {
  if (!items.length) return '';
  const serialized = JSON.stringify(items.map(i => ({ id: i.id, name: i.name, maxScore: i.maxScore, weight: i.weight, criteria: i.criteria })));
  return `${serialized.length}:${serialized.slice(0, 600)}:${serialized.slice(-600)}`;
}

function createScoringInputSignature(bidDoc: EvaluationDocumentContent | null, frameworkItems: ScoringItem[]) {
  if (!bidDoc) return '';
  const bidContent = String(bidDoc.content || '').trim();
  const items = Array.isArray(frameworkItems) ? frameworkItems : [];
  const itemsJson = JSON.stringify(items);
  // 与 backend aiEvaluationStore.createScoringInputSignature 保持一致，保证
  // report.inputSignature 能在前端匹配到，评标报告才能展示。
  return [
    bidContent.length,
    bidContent.slice(0, 800),
    bidContent.slice(-800),
    itemsJson.length,
    itemsJson.slice(0, 800),
    itemsJson.slice(-800),
  ].join('\n---yibiao-ai-eval-scoring---\n');
}

// ---------------------------------------------------------------------------
// Bid section (标段) detection + item filtering
// 与 backend aiEvaluationTask.cjs 中的同名工具保持算法一致：
// 识别投标文件属于哪个标段（第几包），用于展示标段徽标，
// 并在计算评分输入签名时与后端对框架项做同样的标段过滤，
// 保证 report.inputSignature 能在前端匹配到。
// ---------------------------------------------------------------------------

const SECTION_NUMBERS: Record<string, number> = {
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5,
  '六': 6, '七': 7, '八': 8, '九': 9, '十': 10,
};

function sectionNumberFromMatch(raw: string): number {
  if (/^\d+$/.test(raw)) return Number(raw);
  return SECTION_NUMBERS[raw] ?? -1;
}

function detectBidSection(content: string): { number: number; label: string } | null {
  const text = String(content || '').slice(0, 20000);
  const re = /第\s*(?<num>\d+|[一二三四五六七八九十])\s*(?:包|标段)/g;
  const counts = new Map<number, number>();
  let m: RegExpExecArray | null;
  let matched = false;
  while ((m = re.exec(text)) !== null) {
    matched = true;
    const num = sectionNumberFromMatch(m.groups?.num ?? m[1]);
    if (num > 0) counts.set(num, (counts.get(num) || 0) + 1);
  }
  if (!matched) return null;
  let best = -1;
  let bestCount = 0;
  for (const [num, count] of counts.entries()) {
    if (count > bestCount) {
      best = num;
      bestCount = count;
    }
  }
  return best > 0 ? { number: best, label: `第${best}包` } : null;
}

function firstSectionNumber(item: ScoringItem): number {
  const haystack = `${item.name || ''} ${item.source || ''} ${item.criteria || ''}`;
  const re = /第\s*(\d+|[一二三四五六七八九十])\s*(?:包|标段)/g;
  const m = re.exec(haystack);
  if (!m) return -1;
  return sectionNumberFromMatch(m[1]);
}

function filterItemsBySection(items: ScoringItem[], sectionNumber: number): ScoringItem[] {
  if (!Array.isArray(items) || !sectionNumber) return items;
  return items.filter((item) => {
    const tag = firstSectionNumber(item);
    // 无标段标签 → 通用项（适用于所有标段），保留；标注其他标段 → 剔除。
    if (tag < 0) return true;
    return tag === sectionNumber;
  });
}

function normalizeBackgroundTaskState(state?: Partial<BackgroundTaskState> | null): BackgroundTaskState | undefined {
  if (!state || typeof state !== 'object') return undefined;
  const type = state.type === 'framework-extraction' || state.type === 'evaluation-run' ? state.type : undefined;
  const status = state.status === 'running' || state.status === 'success' || state.status === 'error' ? state.status : undefined;
  if (!type || !status || typeof state.task_id !== 'string') return undefined;

  return {
    task_id: state.task_id,
    type,
    status,
    progress: Number.isFinite(Number(state.progress)) ? Number(state.progress) : 0,
    logs: Array.isArray(state.logs) ? state.logs.map((item) => String(item)) : [],
    started_at: typeof state.started_at === 'string' ? state.started_at : new Date().toISOString(),
    updated_at: typeof state.updated_at === 'string' ? state.updated_at : new Date().toISOString(),
    error: typeof state.error === 'string' ? state.error : undefined,
  };
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function DocumentFilePill({ document, onRemove, removeDisabled = false }: { document: EvaluationDocumentContent; onRemove?: () => void; removeDisabled?: boolean }) {
  return (
    <UploadFilePill
      badge={getFileBadge(document)}
      name={document.fileName}
      meta={`${document.source === 'technical-plan' ? '技术方案' : '上传解析'} · ${formatContentLength(document.content)} · ${formatImportedAt(document.importedAt)}`}
      onRemove={onRemove}
      removeDisabled={removeDisabled}
      removeLabel="移除"
      removeAriaLabel={`移除${document.role === 'tender' ? '招标文件' : '投标文件'}`}
    />
  );
}

function DetailBlock({ label, children }: { label: string; children: string }) {
  return (
    <div className="ai-eval-detail-block">
      <strong>{label}</strong>
      <MarkdownFullscreenViewer className="markdown-viewer ai-eval-detail-markdown" showFullscreen={false}>
        <MarkdownRenderer>
          {children || '未提供'}
        </MarkdownRenderer>
      </MarkdownFullscreenViewer>
    </div>
  );
}

function ScoringResultItem({ result, item, expanded, onToggle }: { result: ScoringResult; item?: ScoringItem; expanded: boolean; onToggle: () => void }) {
  return (
    <article className={`ai-eval-result-item${expanded ? ' is-expanded' : ''}`}>
      <div className="ai-eval-result-row">
        <button
          type="button"
          className="ai-eval-result-toggle"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className="ai-eval-result-chevron" aria-hidden="true">{expanded ? '-' : '+'}</span>
          <span className="ai-eval-result-title-wrap">
            <span>
              <strong>{item?.name || result.itemId}</strong>
              <em className={`ai-eval-verdict is-${result.verdict}`}>{result.verdict}</em>
              <em className="ai-eval-score-badge">{result.score}/{result.maxScore} 分 ({formatPercent(result.rate)})</em>
            </span>
            <small>{result.comment}</small>
          </span>
        </button>
      </div>

      {expanded && (
        <div className="ai-eval-result-detail">
          <DetailBlock label="评分标准">{item?.criteria || '未提供'}</DetailBlock>
          <DetailBlock label="投标文件证据">{result.evidence}</DetailBlock>
          <DetailBlock label="证据来源">{result.evidenceSource}</DetailBlock>
          <DetailBlock label="AI 评语">{result.comment}</DetailBlock>
          {result.imageNote ? <DetailBlock label="图片标注">{result.imageNote}</DetailBlock> : null}
        </div>
      )}
    </article>
  );
}

function EmptyState({ title, description, action, error = false }: { title: string; description: string; action?: React.ReactNode; error?: boolean }) {
  return (
    <div className={`ai-eval-empty-state${error ? ' is-error' : ''}`}>
      <strong>{title}</strong>
      <p>{description}</p>
      {action}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Page
// ---------------------------------------------------------------------------

export default function AiEvaluationPage() {
  // ---- State ----
  const [step, setStep] = useState<EvaluationStep>('documents');
  const [tenderDocument, setTenderDocument] = useState<EvaluationDocumentContent | null>(null);
  const [bidDocument, setBidDocument] = useState<EvaluationDocumentContent | null>(null);
  const [activeDocumentTab, setActiveDocumentTab] = useState<'tender' | 'bid'>('tender');
  const [frameworkItems, setFrameworkItems] = useState<ScoringItem[]>([]);
  const [frameworkExtractionStatus, setFrameworkExtractionStatus] = useState<'idle' | 'running' | 'success' | 'error' | 'cancelled'>('idle');
  const [frameworkTask, setFrameworkTask] = useState<BackgroundTaskState | undefined>();
  const [scoringResults, setScoringResults] = useState<ScoringResult[]>([]);
  const [scoringStatus, setScoringStatus] = useState<'idle' | 'running' | 'success' | 'error' | 'cancelled'>('idle');
  const [scoringTask, setScoringTask] = useState<BackgroundTaskState | undefined>();
  const [report, setReport] = useState<EvaluationReport | undefined>();
  const [expandedResultId, setExpandedResultId] = useState<string | undefined>();
  const [busy, setBusy] = useState<'tender-upload' | 'bid-upload' | 'technical-plan' | 'remove' | null>(null);

  // ---- Refs ----
  const hydratedRef = useRef(false);
  const autoStartedFrameworkRef = useRef('');
  const autoStartedScoringRef = useRef('');
  const activeTaskTypesRef = useRef<Set<string> | null>(null);
  const { showToast } = useToast();
  const { showDocumentParseNotice } = useDocumentParseNotice();

  // ---- Derived state ----
  const tenderSignature = useMemo(() => createDocumentSignature(tenderDocument), [tenderDocument]);
  const bidSignature = useMemo(() => createDocumentSignature(bidDocument), [bidDocument]);
  const frameworkSignature = useMemo(() => createFrameworkSignature(frameworkItems), [frameworkItems]);
  // 识别投标文件标段；前端仅用于展示徽标 + 计算评分签名时与后端做同样的过滤。
  const detectedSection = useMemo(() => detectBidSection(bidDocument?.content ?? ''), [bidDocument]);
  // 评分框架仍可能包含招标文件里其他标段的评分项（如框架先于投标文件解析）。
  // 评分输入签名与展示都使用按标段过滤后的评分项，保证前后端签名一致、界面只显示本标段项。
  const effectiveFrameworkItems = useMemo(() => {
    if (!detectedSection) return frameworkItems;
    return filterItemsBySection(frameworkItems, detectedSection.number);
  }, [frameworkItems, detectedSection]);
  const scoringInputSignature = useMemo(() => createScoringInputSignature(bidDocument, effectiveFrameworkItems), [bidDocument, effectiveFrameworkItems]);

  const hasAnyDocument = Boolean(tenderDocument || bidDocument);
  const canProceed = Boolean(tenderDocument && bidDocument);

  const activeIndex = steps.indexOf(step);
  const activeDocument = activeDocumentTab === 'tender' ? tenderDocument : bidDocument;

  const frameworkRunning = frameworkExtractionStatus === 'running' || frameworkTask?.status === 'running';
  const scoringRunning = scoringStatus === 'running' || scoringTask?.status === 'running';
  const backgroundRunning = frameworkRunning || scoringRunning;
  const documentsLocked = busy !== null || backgroundRunning;

  const frameworkMatchesTender = Boolean(tenderSignature && frameworkSignature);
  // Running/error reflect live task state regardless of signature match, so a
  // freshly-started run (empty items) still shows "进行中" / progress bar.
  // The signature gate only hides stale *successful* content from a different tender.
  const visibleFrameworkStatus = frameworkMatchesTender || frameworkExtractionStatus === 'running' || frameworkExtractionStatus === 'error' || frameworkExtractionStatus === 'cancelled'
    ? frameworkExtractionStatus
    : 'idle';
  const visibleFrameworkItems = frameworkMatchesTender
    ? (detectedSection ? effectiveFrameworkItems : frameworkItems)
    : [];

  const reportMatchesScoring = Boolean(scoringInputSignature && report?.inputSignature === scoringInputSignature);
  const visibleReport = reportMatchesScoring ? report : undefined;

  const hasAnyWorkspaceData = Boolean(
    hasAnyDocument
    || frameworkItems.length
    || scoringResults.length
    || report
    || frameworkTask
    || scoringTask
    || step !== 'documents'
  );

  // ---- Workspace state helpers ----

  function applyWorkspaceState(state: EvaluationWorkspaceState, options: { syncViewState?: boolean } = {}) {
    const syncViewState = options.syncViewState !== false;
    setTenderDocument(state.tenderDocument || null);
    setBidDocument(state.bidDocument || null);
    setFrameworkItems(Array.isArray(state.frameworkItems) ? state.frameworkItems : []);
    setFrameworkExtractionStatus(state.frameworkExtractionStatus || 'idle');
    setFrameworkTask(normalizeBackgroundTaskState(state.frameworkTask));
    setScoringResults(Array.isArray(state.scoringResults) ? state.scoringResults : []);
    setScoringStatus(state.scoringStatus || 'idle');
    setScoringTask(normalizeBackgroundTaskState(state.scoringTask));
    setReport(state.report);
    if (syncViewState) {
      setStep(state.step && steps.includes(state.step) ? state.step : 'documents');
    }
  }

  function applyWorkspacePatch(patch: Partial<EvaluationWorkspaceState>) {
    const has = (field: keyof EvaluationWorkspaceState) => Object.prototype.hasOwnProperty.call(patch, field);
    if (has('tenderDocument')) setTenderDocument(patch.tenderDocument || null);
    if (has('bidDocument')) setBidDocument(patch.bidDocument || null);
    if (has('frameworkItems')) setFrameworkItems(Array.isArray(patch.frameworkItems) ? patch.frameworkItems : []);
    if (has('frameworkExtractionStatus')) setFrameworkExtractionStatus(patch.frameworkExtractionStatus || 'idle');
    if (has('frameworkTask')) setFrameworkTask(normalizeBackgroundTaskState(patch.frameworkTask));
    if (has('scoringResults')) setScoringResults(Array.isArray(patch.scoringResults) ? patch.scoringResults : []);
    if (has('scoringStatus')) setScoringStatus(patch.scoringStatus || 'idle');
    if (has('scoringTask')) setScoringTask(normalizeBackgroundTaskState(patch.scoringTask));
    if (has('report')) setReport(patch.report);
  }

  function persistState(partial: Partial<EvaluationWorkspaceState>, fallbackMessage: string) {
    void window.yibiao?.aiEvaluation.updateState(partial)
      .catch((error) => {
        showToast(error instanceof Error ? error.message : fallbackMessage, 'error');
      });
  }

  function persistViewState(overrides: Partial<EvaluationWorkspaceState> = {}) {
    void window.yibiao?.aiEvaluation.updateState({ step, ...overrides })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '保存页面状态失败', 'error');
      });
  }

  // ---- Effects ----

  // Hydrate on mount
  useEffect(() => {
    let canceled = false;

    void window.yibiao?.aiEvaluation.loadState()
      .then((state) => {
        if (canceled || !state) return;
        applyWorkspaceState(state);
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '读取AI评标缓存失败', 'error');
      })
      .finally(() => {
        if (!canceled) {
          hydratedRef.current = true;
          if (activeTaskTypesRef.current) {
            markStaleTasksWithoutActive(activeTaskTypesRef.current);
          }
        }
      });

    return () => { canceled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist view state on step change
  useEffect(() => {
    if (!hydratedRef.current) return;
    persistViewState();
  }, [step]);

  // Subscribe to task events
  useEffect(() => {
    if (!window.yibiao?.tasks) return;

    const unsubscribe = window.yibiao.tasks.onTaskEvent((event) => {
      if (event.aiEvaluation) {
        applyWorkspaceState(event.aiEvaluation, { syncViewState: false });
      }
      if (event.aiEvaluationPatch) {
        applyWorkspacePatch(event.aiEvaluationPatch);
      }
    });

    void window.yibiao.tasks.getActiveTasks()
      .then((tasks) => {
        const activeTypes = new Set((Array.isArray(tasks) ? tasks : [])
          .map((task) => {
            const type = task && typeof task === 'object' ? (task as { type?: string }).type : '';
            return typeof type === 'string' ? type : '';
          }));
        activeTaskTypesRef.current = activeTypes;
        if (hydratedRef.current) {
          markStaleTasksWithoutActive(activeTypes);
        }
      })
      .catch((error) => {
        console.warn('获取AI评标后台任务状态失败', error);
      });

    return unsubscribe;
  }, []);

  // Auto-start framework extraction when entering step 2
  useEffect(() => {
    if (!hydratedRef.current || step !== 'framework' || !tenderDocument || !tenderSignature) return;
    if (frameworkRunning) return;

    void prepareFrameworkExtraction(false);
  }, [frameworkRunning, frameworkItems.length, step, tenderDocument, tenderSignature]);

  // ---- Task management ----

  function markStaleTasksWithoutActive(activeTypes: Set<string>) {
    if (!activeTypes.has('framework-extraction')) {
      markStaleFrameworkTask();
    }
    if (!activeTypes.has('evaluation-run')) {
      markStaleScoringTask();
    }
  }

  function markStaleFrameworkTask() {
    setFrameworkExtractionStatus((prev) => prev === 'running' ? 'error' : prev);
    setFrameworkTask((prev) => prev?.status === 'running'
      ? { ...prev, status: 'error', progress: 100, error: '上次解析未完成，请重新解析', logs: ['上次解析未完成，请重新解析。'], updated_at: new Date().toISOString() }
      : prev);
  }

  function markStaleScoringTask() {
    setScoringStatus((prev) => prev === 'running' ? 'error' : prev);
    setScoringTask((prev) => prev?.status === 'running'
      ? { ...prev, status: 'error', progress: 100, error: '上次评标未完成，请重新开始', logs: ['上次评标未完成，请重新评标。'], updated_at: new Date().toISOString() }
      : prev);
  }

  function goToOffset(offset: number) {
    const nextStep = steps[activeIndex + offset];
    if (nextStep) switchStep(nextStep);
  }

  function switchStep(nextStep: EvaluationStep) {
    if (nextStep === 'framework' && !tenderDocument) {
      showToast('请先准备招标文件', 'info');
      return;
    }
    if (nextStep === 'scoring' && visibleFrameworkStatus !== 'success') {
      showToast('请先完成评标框架解析', 'info');
      return;
    }
    setStep(nextStep);
  }

  // ---- Document actions ----

  async function importDocument(role: 'tender' | 'bid', filePaths?: string[]) {
    const label = role === 'tender' ? '招标文件' : '投标文件';
    if (documentsLocked) return;

    try {
      const importer = window.yibiao?.aiEvaluation.importDocument;
      if (typeof importer !== 'function') {
        throw new Error('文件解析接口尚未加载，请重启应用后重试');
      }

      setBusy(role === 'tender' ? 'tender-upload' : 'bid-upload');
      const result = await importer(role, filePaths);

      if (!result?.success) {
        const message = result?.message || `未选择${label}`;
        if (isLibreOfficeRequiredMessage(message)) {
          showDocumentParseNotice(message);
          return;
        }
        showToast(message, message.includes('失败') || !result?.success ? 'error' : 'info');
        return;
      }

      applyWorkspaceState(await window.yibiao.aiEvaluation.loadState());
      const successMessage = result.message || `${label}已解析`;
      showToast(successMessage, 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : `${label}解析失败`;
      if (isLibreOfficeRequiredMessage(message)) {
        showDocumentParseNotice(message);
        return;
      }
      showToast(message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function importTenderFromTechnicalPlan() {
    if (documentsLocked) return;
    if (!window.yibiao?.aiEvaluation?.importTenderFromTechnicalPlan) {
      showToast('AI评标缓存接口尚未加载，请重启应用后重试', 'error');
      return;
    }

    try {
      setBusy('technical-plan');
      const result = await window.yibiao.aiEvaluation.importTenderFromTechnicalPlan();
      if (!result?.success) {
        showToast(result?.message || '技术方案中暂无可读取的招标文件正文', 'info');
        return;
      }
      applyWorkspaceState(await window.yibiao.aiEvaluation.loadState());
      showToast(result.message || '已从技术方案读取招标文件', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取技术方案招标文件失败', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function importBidFromTechnicalPlan() {
    if (documentsLocked) return;
    if (!window.yibiao?.aiEvaluation?.importBidFromTechnicalPlan) {
      showToast('AI评标缓存接口尚未加载，请重启应用后重试', 'error');
      return;
    }

    try {
      setBusy('technical-plan');
      const result = await window.yibiao.aiEvaluation.importBidFromTechnicalPlan();
      if (!result?.success) {
        showToast(result?.message || '技术方案中暂无可读取的投标文件正文', 'info');
        return;
      }
      applyWorkspaceState(await window.yibiao.aiEvaluation.loadState());
      showToast(result.message || '已从技术方案读取投标文件', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取技术方案投标文件失败', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function removeDocument(role: 'tender' | 'bid') {
    if (documentsLocked) return;

    const label = role === 'tender' ? '招标文件' : '投标文件';
    setBusy('remove');
    try {
      await window.yibiao?.aiEvaluation.removeDocument(role);
      const state = await window.yibiao.aiEvaluation.loadState();
      applyWorkspaceState({ ...state, step: role === 'tender' && step !== 'documents' ? 'documents' : state.step });
    } catch (error) {
      showToast(error instanceof Error ? error.message : `移除${label}失败`, 'error');
    } finally {
      setBusy(null);
    }
  }

  // ---- Framework extraction ----

  async function prepareFrameworkExtraction(force: boolean) {
    if (!tenderDocument || !tenderSignature) {
      showToast('请先准备招标文件', 'info');
      return;
    }

    if (!force) {
      if (visibleFrameworkItems.length > 0) return;           // 已有框架，自动启动流程无需重复
      if (autoStartedFrameworkRef.current === tenderSignature) return; // 已自动启动过
    }

    await startFrameworkExtraction(tenderSignature);
  }

  async function startFrameworkExtraction(signature: string) {
    if (!tenderDocument) {
      showToast('请先准备招标文件', 'info');
      return;
    }

    autoStartedFrameworkRef.current = signature;
    const startedAt = new Date().toISOString();

    setFrameworkExtractionStatus('running');
    setFrameworkItems([]);
    setScoringResults([]);
    setScoringStatus('idle');
    setScoringTask(undefined);
    setReport(undefined);
    setFrameworkTask({
      task_id: `local-${Date.now()}`,
      type: 'framework-extraction',
      status: 'running',
      progress: 5,
      logs: ['正在启动评标框架解析任务。'],
      started_at: startedAt,
      updated_at: startedAt,
    });

    try {
      const starter = window.yibiao?.tasks.startEvaluationFrameworkExtraction;
      if (typeof starter !== 'function') {
        throw new Error('后台任务接口尚未加载，请重启应用后重试');
      }

      await starter({ tenderSignature: signature });
      showToast('评标框架解析任务已在后台启动', 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : '启动评标框架解析失败';
      setFrameworkExtractionStatus('error');
      setFrameworkTask((prev) => prev ? { ...prev, status: 'error', progress: 100, error: message, logs: [message], updated_at: new Date().toISOString() } : prev);
      showToast(message, 'error');
    }
  }

  // ---- Scoring ----

  async function prepareEvaluationRun(force: boolean, resume = false) {
    if (!bidDocument || !scoringInputSignature) {
      showToast('请先准备投标文件和评标框架', 'info');
      return;
    }

    if (!force) {
      if (scoringResults.length > 0) return;
      if (autoStartedScoringRef.current === scoringInputSignature) return;
    }

    // 续评：携带已评出的中间结果，让后台仅评剩余项；仅携带本标段项，避免混入其他标段的旧结果
    const resumeResults = resume && scoringResults.length > 0
      ? scoringResults.filter((r) => effectiveFrameworkItems.some((i) => i.id === r.itemId))
      : undefined;
    await startEvaluationRun(scoringInputSignature, resumeResults);
  }

  async function startEvaluationRun(signature: string, resumeResults?: ScoringResult[]) {
    if (!bidDocument || !frameworkItems.length) {
      showToast('请先完成文档导入和评标框架解析', 'info');
      return;
    }

    const isResuming = Boolean(resumeResults && resumeResults.length > 0);
    autoStartedScoringRef.current = signature;
    const startedAt = new Date().toISOString();

    setScoringStatus('running');
    // 续评时保留已评结果，全新评标时清空
    setScoringResults(isResuming ? resumeResults ?? [] : []);
    setReport(undefined);
    setScoringTask({
      task_id: `local-${Date.now()}`,
      type: 'evaluation-run',
      status: 'running',
      progress: 5,
      logs: [isResuming ? '正在继续逐项评标任务。' : '正在启动逐项评标任务。'],
      started_at: startedAt,
      updated_at: startedAt,
    });

    try {
      const starter = window.yibiao?.tasks.startEvaluationRun;
      if (typeof starter !== 'function') {
        throw new Error('后台任务接口尚未加载，请重启应用后重试');
      }

      await starter({ inputSignature: signature, ...(isResuming ? { resumeResults } : {}) });
      showToast(isResuming ? '已在继续评标剩余项' : '逐项评标任务已在后台启动', 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : '启动逐项评标失败';
      setScoringStatus('error');
      setScoringTask((prev) => prev ? { ...prev, status: 'error', progress: 100, error: message, logs: [message], updated_at: new Date().toISOString() } : prev);
      showToast(message, 'error');
    }
  }

  async function cancelFrameworkExtraction() {
    try {
      await window.yibiao?.aiEvaluation.cancelTask('framework-extraction');
      showToast('已取消评标框架解析', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '取消任务失败', 'error');
    }
  }

  async function cancelEvaluationRun() {
    try {
      await window.yibiao?.aiEvaluation.cancelTask('evaluation-run');
      showToast('已取消逐项评标', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '取消任务失败', 'error');
    }
  }

  // ---- Reset ----

  function resetWorkspace() {
    autoStartedFrameworkRef.current = '';
    autoStartedScoringRef.current = '';
    setStep('documents');
    setTenderDocument(null);
    setBidDocument(null);
    setActiveDocumentTab('tender');
    setFrameworkItems([]);
    setFrameworkExtractionStatus('idle');
    setFrameworkTask(undefined);
    setScoringResults([]);
    setScoringStatus('idle');
    setScoringTask(undefined);
    setReport(undefined);
    setExpandedResultId(undefined);
    void window.yibiao?.aiEvaluation.clear()
      .then(() => {
        showToast('已重置AI评标', 'success');
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '清空AI评标缓存失败', 'error');
      });
  }

  // ---- Toolbar groups ----

  const primaryActions: Array<{ id: string; label: string; onClick: () => void; disabled: boolean; variant: 'primary' | 'secondary' }> = [];
  if (step === 'framework') {
    const extractionStatusLabel = frameworkRunning
      ? '停止解析'
      : visibleFrameworkItems.length
        ? '重新解析'
        : '开始解析';
    primaryActions.push({
      id: 'framework-parse',
      label: extractionStatusLabel,
      onClick: () => frameworkRunning
        ? void cancelFrameworkExtraction()
        : void prepareFrameworkExtraction(true),
      disabled: !tenderDocument,
      variant: frameworkRunning ? 'secondary' : 'primary',
    });
  } else if (step === 'scoring') {
    const isScoringCancelled = scoringStatus === 'cancelled';
    const scoringActionLabel = scoringRunning
      ? '停止评标'
      : isScoringCancelled
        ? scoringResults.length > 0
          ? '继续评标'
          : '开始评标'
        : scoringResults.length > 0
          ? '重新评标'
          : '开始评标';
    primaryActions.push({
      id: 'scoring-run',
      label: scoringActionLabel,
      onClick: () => scoringRunning
        ? void cancelEvaluationRun()
        : isScoringCancelled && scoringResults.length > 0
          ? void prepareEvaluationRun(true, true)
          : void prepareEvaluationRun(Boolean(scoringResults.length) || scoringStatus === 'error'),
      disabled: !frameworkItems.length || !bidDocument || frameworkRunning,
      variant: scoringRunning ? 'secondary' : 'primary',
    });
  }

  const toolbarGroups: FloatingToolbarGroup[] = [
    ...(primaryActions.length > 0 ? [{ id: 'ai-eval-primary', actions: primaryActions }] : []),
    {
      id: 'ai-eval-reset',
      actions: [
        {
          id: 'reset',
          label: '重置',
          variant: 'danger',
          disabled: (!hasAnyWorkspaceData && step === 'documents') || backgroundRunning,
          tooltip: '清空当前AI评标数据',
          onClick: resetWorkspace,
        },
        {
          id: 'home',
          label: '首页',
          variant: step === 'documents' ? 'primary' : 'secondary',
          disabled: backgroundRunning,
          tooltip: backgroundRunning ? '请等待当前任务结束后再返回' : '回到导入文档',
          onClick: () => switchStep('documents'),
        },
      ],
    },
    {
      id: 'ai-eval-navigation',
      actions: [
        {
          id: 'previous-step',
          label: '上一步',
          icon: <ToolbarArrowLeftIcon />,
          disabled: activeIndex <= 0 || backgroundRunning,
          tooltip: activeIndex <= 0 ? '当前已经是第一步' : `返回${stepLabels[steps[activeIndex - 1]]}`,
          onClick: () => goToOffset(-1),
        },
        {
          id: 'next-step',
          label: '下一步',
          icon: <ToolbarArrowRightIcon />,
          variant: 'primary',
          disabled: activeIndex >= steps.length - 1
            || (step === 'documents' && !tenderDocument)
            || (step === 'framework' && visibleFrameworkStatus !== 'success')
            || backgroundRunning,
          tooltip: activeIndex >= steps.length - 1
            ? '当前已经是最后一步'
            : step === 'documents' && !tenderDocument
              ? '请先准备招标文件'
              : step === 'framework' && visibleFrameworkStatus !== 'success'
                ? '请先完成评标框架解析'
                : `进入${stepLabels[steps[activeIndex + 1]]}`,
          onClick: () => goToOffset(1),
        },
      ],
    },
  ];

  // ---- Render helpers ----

  function renderStatusBadge(status: string, extra?: string) {
    return (
      <div className={`ai-eval-status is-${status}`}>
        <span>{statusLabels[status] || status}</span>
        {extra ? <small>{extra}</small> : null}
      </div>
    );
  }

  function renderDocumentTabs() {
    if (!tenderDocument && !bidDocument) return null;
    const tabs: Array<{ id: 'tender' | 'bid'; label: string }> = [];
    if (tenderDocument) tabs.push({ id: 'tender', label: '招标文件' });
    if (bidDocument) tabs.push({ id: 'bid', label: '投标文件' });
    if (tabs.length <= 1) return null;

    return (
      <div className="document-switch-tabs" role="tablist" aria-label="AI评标正文切换">
        {tabs.map((tab) => {
          const isActive = tab.id === activeDocumentTab;
          return (
            <button
              type="button"
              className={`document-switch-tab${isActive ? ' is-active' : ''}`}
              role="tab"
              aria-selected={isActive}
              key={tab.id}
              onClick={() => setActiveDocumentTab(tab.id)}
            >
              <strong>{tab.label}</strong>
            </button>
          );
        })}
      </div>
    );
  }

  function renderDocumentReader() {
    return (
      <section className="ai-eval-reader-card analysis-markdown-card">
        <div className="analysis-result-head ai-eval-reader-head">
          <strong>{activeDocumentTab === 'tender' ? '招标文件正文' : '投标文件正文'}</strong>
          <span>{activeDocument ? `${activeDocument.fileName} · ${activeDocument.source === 'technical-plan' ? '技术方案' : '上传解析'}` : '等待上传'}</span>
        </div>

        {activeDocument ? (
          <MarkdownFullscreenViewer className="markdown-viewer ai-eval-markdown-viewer" title={`${activeDocument.fileName}全屏查看`}>
            <MarkdownRenderer>
              {activeDocument.content}
            </MarkdownRenderer>
          </MarkdownFullscreenViewer>
        ) : (
          <div className="markdown-empty-state ai-eval-empty-reader">
            <strong>尚未准备{activeDocumentTab === 'tender' ? '招标文件' : '投标文件'}</strong>
            <p>{activeDocumentTab === 'tender' ? '可从技术方案读取招标文件，也可以直接上传并解析成 Markdown。' : '请上传投标文件，页面会在这里展示解析后的 Markdown 正文。'}</p>
          </div>
        )}
      </section>
    );
  }

  function renderFrameworkCommandBar() {
    return (
      <section className="ai-eval-command-bar">
        <div>
          <span className="section-kicker">STEP 02</span>
          <strong>评标框架</strong>
          <p>从招标文件中提取四大类评分框架（技术、商务、资格审查、报价审查），确认后可手动调整。</p>
        </div>
        {renderStatusBadge(visibleFrameworkStatus, visibleFrameworkStatus === 'success' ? `共 ${visibleFrameworkItems.length} 个评分项` : undefined)}
        {detectedSection && (
          <div className="ai-eval-status is-section" title={`已识别投标文件标段：${detectedSection.label}`}>
            <span>已识别标段 · {detectedSection.label}</span>
          </div>
        )}
      </section>
    );
  }

  function renderFrameworkContent() {
    if (visibleFrameworkStatus === 'running') {
      return (
        <section className="ai-eval-reader-card analysis-markdown-card">
          <div className="analysis-result-head ai-eval-reader-head">
            <strong>评标框架</strong>
            <span>AI 正在解析招标文件中的评分框架。</span>
          </div>
          <div className="markdown-empty-state ai-eval-empty-reader">
            <strong>AI 正在解析评标框架</strong>
            <p>{frameworkTask?.logs?.[frameworkTask.logs.length - 1] || '正在从招标文件中提取评分项和评分标准。'}</p>
            {frameworkTask && <ProgressBar value={frameworkTask.progress} label={`评标框架解析进度 ${frameworkTask.progress}%`} />}
            {frameworkTask?.logs?.length ? (
              <div className="ai-eval-log-panel">
                {frameworkTask.logs.map((log, i) => <div key={i}>{log}</div>)}
              </div>
            ) : null}
          </div>
        </section>
      );
    }

    if (visibleFrameworkStatus === 'error') {
      return (
        <section className="ai-eval-reader-card analysis-markdown-card">
          <div className="analysis-result-head ai-eval-reader-head">
            <strong>评标框架</strong>
            <span>解析出错</span>
          </div>
          <EmptyState
            error
            title={frameworkTask?.error || '评标框架解析失败'}
            description="请确认模型配置可用，或重新解析当前招标文件。"
            action={(
              <button type="button" className="secondary-action" onClick={() => void prepareFrameworkExtraction(true)} disabled={!tenderDocument || frameworkRunning}>
                重新解析
              </button>
            )}
          />
        </section>
      );
    }

    if (!visibleFrameworkItems.length) {
      return (
        <section className="ai-eval-reader-card analysis-markdown-card">
          <div className="analysis-result-head ai-eval-reader-head">
            <strong>评标框架</strong>
            <span>等待解析</span>
          </div>
          <EmptyState
            title="等待评标框架解析"
            description={'进入本步骤后会自动解析，也可以点击上方“开始解析”。'}
          />
        </section>
      );
    }

    // Group items by category
    const grouped: Record<string, ScoringItem[]> = {};
    for (const item of visibleFrameworkItems) {
      if (!grouped[item.category]) grouped[item.category] = [];
      grouped[item.category].push(item);
    }

    return (
      <section className="ai-eval-reader-card analysis-markdown-card" style={{ overflow: 'auto' }}>
        <div className="analysis-result-head ai-eval-reader-head">
          <div className="ai-eval-reader-heading">
            <strong>评标框架详情</strong>
            <span>{visibleFrameworkStatus === 'success' ? `已完成 · 共 ${visibleFrameworkItems.length} 个评分项` : '等待解析'}</span>
          </div>
        </div>
        <div className="ai-eval-framework-content">
          {categoryOrder.map((category) => {
            const items = grouped[category];
            if (!items?.length) return null;
            const totalMax = items.reduce((sum, i) => sum + i.maxScore, 0);
            return (
              <div className="ai-eval-framework-section" key={category}>
                <div className="ai-eval-framework-section-head">
                  <strong>{CATEGORY_LABELS[category]}</strong>
                  <span>{items.length} 项 · 满分合计 {totalMax} 分</span>
                </div>
                <div className="ai-eval-framework-table-wrap">
                  <table className="ai-eval-framework-table">
                    <thead>
                      <tr>
                        <th>编号</th>
                        <th>评分项</th>
                        <th style={{ textAlign: 'right' }}>满分</th>
                        <th style={{ textAlign: 'right' }}>权重</th>
                        <th>评分标准</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => (
                        <tr key={item.id}>
                          <td>{item.id}</td>
                          <td>{item.name}</td>
                          <td style={{ textAlign: 'right' }}>{item.maxScore || '-'}</td>
                          <td style={{ textAlign: 'right' }}>
                            {item.weight !== undefined ? formatPercent(item.weight) : '-'}
                          </td>
                          <td>{item.criteria}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  function renderScoringPanel() {
    const isScoringCancelled = scoringStatus === 'cancelled';

    return (
      <div className="ai-eval-scoring-panel">
        <div className="ai-eval-scoring-title">
          <div>
            <span className="section-kicker">STEP 03</span>
            <h2>逐项评标</h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {renderStatusBadge(scoringStatus, scoringStatus === 'success' ? `${scoringResults.length} 项已完成` : isScoringCancelled ? `${scoringResults.length} 项已评` : undefined)}
          </div>
        </div>

        <div className="ai-eval-scoring-content">
          {scoringRunning && (
            <>
              <div className="ai-eval-result-summary">
                <div>
                  <span className="section-kicker">逐项评标</span>
                  <h3>正在逐项评标</h3>
                  <p>{scoringTask?.logs?.[scoringTask.logs.length - 1] || 'AI 正在逐项评分。'}</p>
                </div>
              </div>
              {scoringTask && <ProgressBar value={scoringTask.progress} label={`逐项评标进度 ${scoringTask.progress}%`} />}
              {scoringTask?.logs?.length ? (
                <div className="ai-eval-log-panel">
                  {scoringTask.logs.map((log, i) => <div key={i}>{log}</div>)}
                </div>
              ) : null}
            </>
          )}

          {scoringStatus === 'error' && (
            <>
              <div className="ai-eval-result-summary">
                <div>
                  <span className="section-kicker">逐项评标</span>
                  <h3>评标失败</h3>
                  <p>{scoringTask?.error || '逐项评标失败，请确认模型配置后重新评标。'}</p>
                </div>
              </div>
              <EmptyState
                error
                title={scoringTask?.error || '逐项评标失败'}
                description="请确认模型配置可用，或重新评标。"
                action={(
                  <button type="button" className="secondary-action" onClick={() => void prepareEvaluationRun(true)} disabled={scoringRunning || !frameworkItems.length || !bidDocument || frameworkRunning}>
                    重新评标
                  </button>
                )}
              />
            </>
          )}

          {isScoringCancelled && (
            <>
              <div className="ai-eval-result-summary">
                <div>
                  <span className="section-kicker">逐项评标</span>
                  <h3>评标已停止</h3>
                  <p>{scoringTask?.error || '逐项评标已停止，可继续评标。'}</p>
                </div>
              </div>

              {scoringResults.length > 0 && (
                <div className="ai-eval-result-summary">
                  <div>
                    <span className="section-kicker">已评结果</span>
                    <h3>已评 {scoringResults.length} 项，剩余 {Math.max(0, visibleFrameworkItems.length - scoringResults.length)} 项待续评</h3>
                  </div>
                </div>
              )}

              {scoringResults.map((result, idx) => {
                const item = visibleFrameworkItems.find(i => i.id === result.itemId);
                return (
                  <ScoringResultItem
                    key={`${result.itemId}-${idx}`}
                    result={result}
                    item={item}
                    expanded={expandedResultId === `${result.itemId}-${idx}`}
                    onToggle={() => setExpandedResultId(expandedResultId === `${result.itemId}-${idx}` ? undefined : `${result.itemId}-${idx}`)}
                  />
                );
              })}

              <EmptyState
                title={scoringResults.length > 0 ? '可继续评标' : '已停止评标'}
                description={scoringResults.length > 0
                  ? '已评出的结果会保留，点击"继续评标"仅评剩余项；如需从头开始请点击"重新评标"。'
                  : '点击上方"开始评标"按钮开始AI评标。'}
                action={(
                  <button type="button" className="primary-action" onClick={() => void prepareEvaluationRun(true, scoringResults.length > 0)} disabled={scoringRunning || !frameworkItems.length || !bidDocument || frameworkRunning}>
                    {scoringResults.length > 0 ? '继续评标' : '开始评标'}
                  </button>
                )}
              />
            </>
          )}

          {scoringStatus === 'success' && scoringResults.length > 0 && (
            <>
              <div className="ai-eval-result-summary">
                <div>
                  <span className="section-kicker">逐项评标</span>
                  <h3>评标结果</h3>
                  <p>共 {scoringResults.length} 项评分结果。</p>
                </div>
              </div>

              {scoringResults.map((result, idx) => {
                const item = visibleFrameworkItems.find(i => i.id === result.itemId);
                return (
                  <ScoringResultItem
                    key={`${result.itemId}-${idx}`}
                    result={result}
                    item={item}
                    expanded={expandedResultId === `${result.itemId}-${idx}`}
                    onToggle={() => setExpandedResultId(expandedResultId === `${result.itemId}-${idx}` ? undefined : `${result.itemId}-${idx}`)}
                  />
                );
              })}
            </>
          )}

          {scoringStatus === 'idle' && scoringResults.length === 0 && (
            <>
              <div className="ai-eval-result-summary">
                <div>
                  <span className="section-kicker">逐项评标</span>
                  <h3>等待评标</h3>
                  <p>对每个评分项，AI从投标文件中定位相关段落，逐项打分并出具评语。</p>
                </div>
              </div>
              <EmptyState
                title="等待逐项评标"
                description={'点击上方"开始评标"按钮启动AI评标。'}
              />
            </>
          )}
        </div>
      </div>
    );
  }

  function renderReportPanel() {
    if (!visibleReport) {
      return (
        <div className="ai-eval-scoring-panel">
          <div className="ai-eval-scoring-title">
            <div>
              <span className="section-kicker">STEP 04</span>
              <h2>评标报告</h2>
            </div>
          </div>
          <div className="ai-eval-scoring-content">
            <EmptyState
              title="尚未生成评标报告"
              description="请先完成逐项评标，系统将自动生成加权评标报告。"
            />
          </div>
        </div>
      );
    }

    const report = visibleReport;

    return (
      <div className="ai-eval-report-panel">
        <div className="ai-eval-report-title">
          <div>
            <span className="section-kicker">STEP 04</span>
            <h2>评标报告</h2>
          </div>
          <span style={{ color: 'var(--yb-text-muted)', fontSize: 12 }}>
            生成于 {formatImportedAt(report.generatedAt)}
          </span>
        </div>

        <div className="ai-eval-report-content">
          {/* Score Hero */}
          <div className="ai-eval-score-hero">
            <div className="ai-eval-score-hero-total">
              <span>总分</span>
              <big>{report.totalScore}<small>/{report.totalMaxScore}</small></big>
            </div>
            <div className="ai-eval-score-hero-divider" />
            <div className="ai-eval-score-hero-rate">{formatPercent(report.totalRate)}</div>
          </div>

          {/* Category Scores */}
          <div className="ai-eval-category-scores">
            {report.categoryScores.map((cat) => (
              <div className="ai-eval-category-card" key={cat.category}>
                <span>{CATEGORY_LABELS[cat.category] || cat.category}</span>
                <strong>{cat.score}<small>/{cat.maxScore}</small></strong>
                <em style={{ color: cat.rate >= 0.8 ? 'var(--yb-success)' : cat.rate >= 0.4 ? 'var(--yb-warning-deep)' : 'var(--yb-danger)' }}>
                  {formatPercent(cat.rate)}
                </em>
              </div>
            ))}
          </div>

          {/* Overall Assessment */}
          {report.overallAssessment && (
            <div className="ai-eval-assessment-card">
              <h3>总体评价</h3>
              <div className="ai-eval-assessment-body">
                {report.overallAssessment}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ---- Main render ----

  return (
    <div className={`ai-evaluation-page is-${step}`}>
      {step === 'documents' ? (
        <>
          <UploadBoard kicker="STEP 01" title="导入文档">
            <UploadRow
              index="01"
              title="招标文件"
              actions={(
                <>
                  <button type="button" className="secondary-action" onClick={() => void importTenderFromTechnicalPlan()} disabled={documentsLocked}>
                    {busy === 'technical-plan' ? '读取中...' : '从技术方案读取'}
                  </button>
                  <button type="button" className="primary-action" onClick={() => void importDocument('tender')} disabled={documentsLocked}>
                    {busy === 'tender-upload' ? '解析中...' : tenderDocument ? '重新上传' : '上传'}
                  </button>
                </>
              )}
            >
              {tenderDocument ? (
                <DocumentFilePill document={tenderDocument} onRemove={() => void removeDocument('tender')} removeDisabled={documentsLocked} />
              ) : (
                <UploadEmpty title="等待招标文件" hint="用于提取评标/评分框架。上传 .docx/.pdf 等格式文件，自动解析为 Markdown。">
                  <button type="button" className="text-button" onClick={() => void importDocument('tender')} disabled={documentsLocked}>选择招标文件</button>
                </UploadEmpty>
              )}
            </UploadRow>

            <UploadRow
              index="02"
              title="投标文件"
              actions={(
                <>
                  <button type="button" className="secondary-action" onClick={() => void importBidFromTechnicalPlan()} disabled={documentsLocked}>
                    {busy === 'technical-plan' ? '读取中...' : '从技术方案读取'}
                  </button>
                  <button type="button" className="primary-action" onClick={() => void importDocument('bid')} disabled={documentsLocked}>
                    {busy === 'bid-upload' ? '解析中...' : bidDocument ? '重新上传' : '上传'}
                  </button>
                </>
              )}
            >
              {bidDocument ? (
                <DocumentFilePill document={bidDocument} onRemove={() => void removeDocument('bid')} removeDisabled={documentsLocked} />
              ) : (
                <UploadEmpty title="等待投标文件" hint="用于逐项评分和对照打分。上传 .docx/.pdf 等格式文件，自动解析为 Markdown。">
                  <button type="button" className="text-button" onClick={() => void importDocument('bid')} disabled={documentsLocked}>选择投标文件</button>
                </UploadEmpty>
              )}
            </UploadRow>
          </UploadBoard>

          {renderDocumentTabs()}
          {renderDocumentReader()}
        </>
      ) : step === 'framework' ? (
        <>
          {renderFrameworkCommandBar()}
          {renderFrameworkContent()}
        </>
      ) : step === 'scoring' ? (
        renderScoringPanel()
      ) : (
        renderReportPanel()
      )}

      <FloatingToolbar groups={toolbarGroups} label="AI评标工具条" docked />
    </div>
  );
}