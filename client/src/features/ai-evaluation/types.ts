/**
 * Type definitions for the AI评标 (AI Bid Evaluation) feature.
 * 4-step workflow: documents -> framework -> scoring -> report
 */

// ---------------------------------------------------------------------------
// Document role — only single tender + single bid
// ---------------------------------------------------------------------------

export type EvaluationDocumentRole = 'tender' | 'bid';

// ---------------------------------------------------------------------------
// Workflow steps — 4 steps
// ---------------------------------------------------------------------------

export type EvaluationStep = 'documents' | 'framework' | 'scoring' | 'report';

// ---------------------------------------------------------------------------
// Scoring categories — 4 categories per user requirements
// ---------------------------------------------------------------------------

export type EvaluationCategory = 'technical' | 'commercial' | 'qualification' | 'pricing';

// ---------------------------------------------------------------------------
// A single imported document
// ---------------------------------------------------------------------------

export interface EvaluationDocumentContent {
  id: string;
  role: EvaluationDocumentRole;
  fileName: string;
  content: string;
  source: 'upload' | 'technical-plan';
  parserLabel?: string;
  importedAt: string;
}

// ---------------------------------------------------------------------------
// One scoring item extracted from tender
// ---------------------------------------------------------------------------

export interface ScoringItem {
  /** e.g. "R1", "R2", ... */
  id: string;
  category: EvaluationCategory;
  /** Scoring item name */
  name: string;
  /** Full marks (points) */
  maxScore: number;
  /** Weight (percentage, 0–1 or percent) */
  weight?: number;
  /** Scoring criteria original text */
  criteria: string;
  /** Location in tender document */
  source: string;
}

// ---------------------------------------------------------------------------
// Result for one scoring item
// ---------------------------------------------------------------------------

export interface ScoringResult {
  /** References ScoringItem.id */
  itemId: string;
  /** Awarded score */
  score: number;
  /** Max score */
  maxScore: number;
  /** Score rate 0–1 */
  rate: number;
  verdict: '满足' | '部分满足' | '不满足';
  /** Evidence from bid document (original quote) */
  evidence: string;
  /** Location in bid document */
  evidenceSource: string;
  /** AI commentary */
  comment: string;
  /** Image annotation when no vision model */
  imageNote?: string;
}

// ---------------------------------------------------------------------------
// Evaluation report
// ---------------------------------------------------------------------------

export interface EvaluationReport {
  totalScore: number;
  totalMaxScore: number;
  totalRate: number;
  categoryScores: Array<{
    category: EvaluationCategory;
    score: number;
    maxScore: number;
    rate: number;
  }>;
  results: ScoringResult[];
  overallAssessment: string;
  generatedAt: string;
  inputSignature: string;
}

// ---------------------------------------------------------------------------
// Background task state (matches RejectionBackgroundTaskState pattern)
// ---------------------------------------------------------------------------

export interface BackgroundTaskState {
  task_id: string;
  type: string;
  status: 'running' | 'success' | 'error';
  progress: number;
  logs: string[];
  started_at: string;
  updated_at: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Extraction status
// ---------------------------------------------------------------------------

export type ExtractionStatus = 'idle' | 'running' | 'success' | 'error' | 'cancelled';

// ---------------------------------------------------------------------------
// Full workspace state
// ---------------------------------------------------------------------------

export interface EvaluationWorkspaceState {
  tenderDocument: EvaluationDocumentContent | null;
  bidDocument: EvaluationDocumentContent | null;
  step?: EvaluationStep;
  // Framework extraction
  frameworkItems?: ScoringItem[];
  frameworkExtractionStatus?: ExtractionStatus;
  frameworkTask?: BackgroundTaskState;
  // Scoring
  scoringResults?: ScoringResult[];
  scoringStatus?: ExtractionStatus;
  scoringTask?: BackgroundTaskState;
  // Report
  report?: EvaluationReport;
}

// ---------------------------------------------------------------------------
// Category labels for display
// ---------------------------------------------------------------------------

export const CATEGORY_LABELS: Record<EvaluationCategory, string> = {
  technical: '技术评分',
  commercial: '商务评分',
  qualification: '资格审查',
  pricing: '报价审查',
};

// ---------------------------------------------------------------------------
// Status labels for display
// ---------------------------------------------------------------------------

export const STATUS_LABELS: Record<string, string> = {
  idle: '未开始',
  running: '进行中',
  success: '已完成',
  error: '出错',
  cancelled: '已停止',
};