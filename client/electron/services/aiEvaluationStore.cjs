const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Path helpers — inline until paths.cjs gets formal exports; the caller
// can also use getAiEvaluationDir / getAiEvaluationDocumentMarkdownPath
// once they land.
function getAiEvaluationDir(app) {
  return path.join(app.getPath('userData'), 'workspace', 'ai-evaluation');
}

function getAiEvaluationDocumentMarkdownPath(app, documentId) {
  const safe = String(documentId || 'document').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(getAiEvaluationDir(app), `${safe}.md`);
}

// ---------------------------------------------------------------------------
// Utilities (same patterns as rejectionCheckStore.cjs)
// ---------------------------------------------------------------------------

function now() {
  return new Date().toISOString();
}

function hasOwn(value, field) {
  return Object.prototype.hasOwnProperty.call(value || {}, field);
}

function safeJsonParse(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function jsonOrNull(value) {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function stableHash(content) {
  return crypto.createHash('sha256').update(String(content || ''), 'utf8').digest('hex');
}

function normalizeStatus(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function normalizeStep(value) {
  return value === 'framework' || value === 'scoring' || value === 'report'
    ? value
    : 'documents';
}

// ---------------------------------------------------------------------------
// Task helpers
// ---------------------------------------------------------------------------

const taskTypeMap = {
  frameworkTask: 'ai-evaluation-framework-extraction',
  scoringTask: 'ai-evaluation-scoring',
};

function taskFromRow(row, taskLogStore) {
  if (!row) return undefined;
  return {
    task_id: row.task_id,
    type: row.type,
    status: normalizeStatus(row.status, ['running', 'success', 'error'], 'running'),
    progress: Number(row.progress || 0),
    logs: taskLogStore.list('ai-evaluation', row.type, row.task_id),
    started_at: row.started_at,
    updated_at: row.updated_at,
    error: row.error || undefined,
    stats: safeJsonParse(row.stats_json, undefined),
  };
}

// ---------------------------------------------------------------------------
// Document helpers
// ---------------------------------------------------------------------------

function resolveMarkdownPath(row, app) {
  const value = String(row.markdown_path || '').trim();
  if (value) {
    return path.isAbsolute(value)
      ? value
      : path.join(path.dirname(getAiEvaluationDir(app)), value);
  }
  return getAiEvaluationDocumentMarkdownPath(app, row.document_id);
}

function documentFromRow(row, app) {
  if (!row) return null;
  const filePath = resolveMarkdownPath(row, app);
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
  return {
    id: row.document_id,
    role: row.role,
    fileName: row.file_name,
    content,
    source: row.source === 'technical-plan' ? 'technical-plan' : 'upload',
    parserLabel: row.parser_label || undefined,
    importedAt: row.imported_at,
  };
}

// ---------------------------------------------------------------------------
// Signature helpers
// ---------------------------------------------------------------------------

function createFrameworkSignature(tenderDocument) {
  if (!tenderDocument) return '';
  const content = String(tenderDocument.content || '').trim();
  return [
    'tender',
    String(tenderDocument.source || 'upload'),
    String(tenderDocument.fileName || ''),
    content.length,
    content.slice(0, 800),
    content.slice(-800),
  ].join('\n---yibiao-ai-eval-framework---\n');
}

function createScoringInputSignature(bidDocument, frameworkItems) {
  if (!bidDocument) return '';
  const bidContent = String(bidDocument.content || '').trim();
  const items = Array.isArray(frameworkItems) ? frameworkItems : [];
  const itemsJson = JSON.stringify(items);
  return [
    bidContent.length,
    bidContent.slice(0, 800),
    bidContent.slice(-800),
    itemsJson.length,
    itemsJson.slice(0, 800),
    itemsJson.slice(-800),
  ].join('\n---yibiao-ai-eval-scoring---\n');
}

function createReportInputSignature(scoringResults) {
  if (!scoringResults) return '';
  const resultsJson = JSON.stringify(scoringResults);
  return [
    resultsJson.length,
    resultsJson.slice(0, 800),
    resultsJson.slice(-800),
  ].join('\n---yibiao-ai-eval-report---\n');
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

function createAiEvaluationStore({ app, db, fileService, technicalPlanStore, taskLogStore }) {
  const aiEvaluationDir = getAiEvaluationDir(app);

  // -----------------------------------------------------------------------
  // Meta
  // -----------------------------------------------------------------------

  function ensureMetaRow() {
    const existing = db.prepare('SELECT * FROM ai_evaluation_meta WHERE id = 1').get();
    if (existing) return existing;
    const timestamp = now();
    db.prepare(`
      INSERT INTO ai_evaluation_meta (
        id, step, framework_extraction_status, scoring_status, updated_at
      ) VALUES (
        1, 'documents', 'idle', 'idle', @timestamp
      )
    `).run({ timestamp });
    return db.prepare('SELECT * FROM ai_evaluation_meta WHERE id = 1').get();
  }

  function updateMeta(fields) {
    ensureMetaRow();
    const entries = Object.entries(fields || {}).filter(([, value]) => value !== undefined);
    if (!entries.length) return;
    const assignments = entries.map(([key]) => `${key} = @${key}`).join(', ');
    db.prepare(`UPDATE ai_evaluation_meta SET ${assignments}, updated_at = @updated_at WHERE id = 1`)
      .run({
        ...Object.fromEntries(entries),
        updated_at: now(),
      });
  }

  // -----------------------------------------------------------------------
  // Documents
  // -----------------------------------------------------------------------

  function saveDocumentRow(values) {
    db.prepare(`
      INSERT INTO ai_evaluation_documents (
        document_id, role, source, file_name, markdown_path,
        content_hash, content_chars, parser_label, imported_at, updated_at
      ) VALUES (
        @document_id, @role, @source, @file_name, @markdown_path,
        @content_hash, @content_chars, @parser_label, @imported_at, @updated_at
      ) ON CONFLICT(document_id) DO UPDATE SET
        role = excluded.role,
        source = excluded.source,
        file_name = excluded.file_name,
        markdown_path = excluded.markdown_path,
        content_hash = excluded.content_hash,
        content_chars = excluded.content_chars,
        parser_label = excluded.parser_label,
        imported_at = excluded.imported_at,
        updated_at = excluded.updated_at
    `).run(values);
  }

  function writePreparedDocumentSync(prepared) {
    fs.mkdirSync(path.dirname(prepared.absolutePath), { recursive: true });
    fs.writeFileSync(prepared.absolutePath, prepared.content, 'utf-8');
  }

  function prepareDocument(role, documentId, metadata) {
    const markdown = String(metadata.content || '').trim();
    if (!markdown) return null;
    const timestamp = now();
    const safeDocumentId = String(documentId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${safeDocumentId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.md`;
    const markdownPath = path.posix.join('ai-evaluation', fileName);
    return {
      content: `${markdown}\n`,
      absolutePath: path.join(path.dirname(aiEvaluationDir), ...markdownPath.split('/')),
      values: {
        document_id: documentId,
        role: role === 'bid' ? 'bid' : 'tender',
        source: metadata.source === 'technical-plan' ? 'technical-plan' : 'upload',
        file_name: String(metadata.fileName || (role === 'bid' ? '投标文件' : '招标文件')),
        markdown_path: markdownPath,
        content_hash: stableHash(markdown),
        content_chars: markdown.length,
        parser_label: metadata.parserLabel ? String(metadata.parserLabel) : null,
        imported_at: metadata.importedAt || timestamp,
        updated_at: timestamp,
      },
    };
  }

  // -----------------------------------------------------------------------
  // Framework
  // -----------------------------------------------------------------------

  function saveFrameworkItem(framework) {
    if (!framework) {
      db.prepare('DELETE FROM ai_evaluation_framework WHERE id = 1').run();
      return;
    }
    db.prepare(`
      INSERT INTO ai_evaluation_framework (id, status, items_json, input_signature, error, updated_at)
      VALUES (1, @status, @items_json, @input_signature, @error, @updated_at)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        items_json = excluded.items_json,
        input_signature = excluded.input_signature,
        error = excluded.error,
        updated_at = excluded.updated_at
    `).run({
      status: normalizeStatus(framework.status, ['idle', 'running', 'success', 'error'], 'idle'),
      items_json: jsonOrNull(framework.items),
      input_signature: framework.inputSignature ? String(framework.inputSignature) : null,
      error: framework.error ? String(framework.error) : null,
      updated_at: framework.updatedAt || now(),
    });
  }

  function loadFramework() {
    const row = db.prepare('SELECT * FROM ai_evaluation_framework WHERE id = 1').get();
    if (!row) {
      return { status: 'idle', items: [], inputSignature: undefined, error: undefined, updatedAt: undefined };
    }
    return {
      status: normalizeStatus(row.status, ['idle', 'running', 'success', 'error'], 'idle'),
      items: safeJsonParse(row.items_json, []),
      inputSignature: row.input_signature || undefined,
      error: row.error || undefined,
      updatedAt: row.updated_at || undefined,
    };
  }

  // -----------------------------------------------------------------------
  // Results (scoring)
  // -----------------------------------------------------------------------

  function saveResultsItem(results) {
    if (!results) {
      db.prepare('DELETE FROM ai_evaluation_results WHERE id = 1').run();
      return;
    }
    db.prepare(`
      INSERT INTO ai_evaluation_results (id, status, results_json, input_signature, error, updated_at)
      VALUES (1, @status, @results_json, @input_signature, @error, @updated_at)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        results_json = excluded.results_json,
        input_signature = excluded.input_signature,
        error = excluded.error,
        updated_at = excluded.updated_at
    `).run({
      status: normalizeStatus(results.status, ['idle', 'running', 'success', 'error'], 'idle'),
      results_json: jsonOrNull(results.results),
      input_signature: results.inputSignature ? String(results.inputSignature) : null,
      error: results.error ? String(results.error) : null,
      updated_at: results.updatedAt || now(),
    });
  }

  function loadResults() {
    const row = db.prepare('SELECT * FROM ai_evaluation_results WHERE id = 1').get();
    if (!row) {
      return { status: 'idle', results: null, inputSignature: undefined, error: undefined, updatedAt: undefined };
    }
    return {
      status: normalizeStatus(row.status, ['idle', 'running', 'success', 'error'], 'idle'),
      results: safeJsonParse(row.results_json, null),
      inputSignature: row.input_signature || undefined,
      error: row.error || undefined,
      updatedAt: row.updated_at || undefined,
    };
  }

  // -----------------------------------------------------------------------
  // Report
  // -----------------------------------------------------------------------

  function saveReportItem(report) {
    if (!report) {
      db.prepare('DELETE FROM ai_evaluation_report WHERE id = 1').run();
      return;
    }
    db.prepare(`
      INSERT INTO ai_evaluation_report (id, report_json, input_signature, generated_at, updated_at)
      VALUES (1, @report_json, @input_signature, @generated_at, @updated_at)
      ON CONFLICT(id) DO UPDATE SET
        report_json = excluded.report_json,
        input_signature = excluded.input_signature,
        generated_at = excluded.generated_at,
        updated_at = excluded.updated_at
    `).run({
      report_json: jsonOrNull(report.report),
      input_signature: report.inputSignature ? String(report.inputSignature) : null,
      generated_at: report.generatedAt || now(),
      updated_at: report.updatedAt || now(),
    });
  }

  function loadReport() {
    const row = db.prepare('SELECT * FROM ai_evaluation_report WHERE id = 1').get();
    if (!row) {
      return { report: null, inputSignature: undefined, generatedAt: undefined, updatedAt: undefined };
    }
    return {
      report: safeJsonParse(row.report_json, null),
      inputSignature: row.input_signature || undefined,
      generatedAt: row.generated_at || undefined,
      updatedAt: row.updated_at || undefined,
    };
  }

  // -----------------------------------------------------------------------
  // Tasks
  // -----------------------------------------------------------------------

  function saveTask(type, task) {
    if (!task) {
      db.prepare('DELETE FROM ai_evaluation_tasks WHERE type = ?').run(type);
      return;
    }
    const timestamp = now();
    db.prepare(`
      INSERT INTO ai_evaluation_tasks (type, task_id, status, progress, stats_json, error, started_at, updated_at)
      VALUES (@type, @task_id, @status, @progress, @stats_json, @error, @started_at, @updated_at)
      ON CONFLICT(type) DO UPDATE SET
        task_id = excluded.task_id,
        status = excluded.status,
        progress = excluded.progress,
        stats_json = excluded.stats_json,
        error = excluded.error,
        started_at = excluded.started_at,
        updated_at = excluded.updated_at
    `).run({
      type,
      task_id: String(task.task_id || ''),
      status: String(task.status || 'running'),
      progress: Math.max(0, Math.min(100, Math.round(Number(task.progress || 0)))),
      stats_json: jsonOrNull(task.stats),
      error: task.error ? String(task.error) : null,
      started_at: task.started_at || timestamp,
      updated_at: task.updated_at || timestamp,
    });
    taskLogStore.sync('ai-evaluation', type, String(task.task_id || ''), task.logs, task.updated_at || timestamp);
  }

  function loadTasks() {
    const tasks = {};
    for (const row of db.prepare('SELECT * FROM ai_evaluation_tasks').all()) {
      const field = Object.keys(taskTypeMap).find(k => taskTypeMap[k] === row.type);
      if (field) tasks[field] = taskFromRow(row, taskLogStore);
    }
    return tasks;
  }

  // -----------------------------------------------------------------------
  // Core load / save / update
  // -----------------------------------------------------------------------

  function loadEvaluation() {
    const meta = db.prepare('SELECT * FROM ai_evaluation_meta WHERE id = 1').get();
    if (!meta) throw new Error('AI评标数据库尚未初始化');

    const tasks = loadTasks();
    const tenderRow = db.prepare("SELECT * FROM ai_evaluation_documents WHERE role = 'tender' LIMIT 1").get();
    const bidRow = db.prepare("SELECT * FROM ai_evaluation_documents WHERE role = 'bid' LIMIT 1").get();
    const tenderDocument = documentFromRow(tenderRow, app);
    const bidDocument = documentFromRow(bidRow, app);
    const frameworkData = loadFramework();
    const resultsData = loadResults();
    const reportData = loadReport();

    return {
      step: normalizeStep(meta.step),
      tenderDocument,
      bidDocument,
      frameworkExtractionStatus: meta.framework_extraction_status || 'idle',
      frameworkItems: frameworkData.items,
      frameworkInputSignature: frameworkData.inputSignature,
      frameworkError: frameworkData.error,
      frameworkUpdatedAt: frameworkData.updatedAt,
      scoringStatus: meta.scoring_status || 'idle',
      scoringResults: resultsData.results,
      scoringInputSignature: resultsData.inputSignature,
      scoringError: resultsData.error,
      scoringUpdatedAt: resultsData.updatedAt,
      report: reportData.report,
      reportInputSignature: reportData.inputSignature,
      reportGeneratedAt: reportData.generatedAt,
      reportUpdatedAt: reportData.updatedAt,
      ...tasks,
    };
  }

  const updateEvaluationTransaction = db.transaction((partial) => {
    ensureMetaRow();

    const metaUpdates = {};
    if (hasOwn(partial, 'step')) metaUpdates.step = normalizeStep(partial.step);
    if (hasOwn(partial, 'frameworkExtractionStatus')) metaUpdates.framework_extraction_status = String(partial.frameworkExtractionStatus || 'idle');
    if (hasOwn(partial, 'scoringStatus')) metaUpdates.scoring_status = String(partial.scoringStatus || 'idle');
    if (Object.keys(metaUpdates).length) updateMeta(metaUpdates);

    // Documents
    if (hasOwn(partial, 'tenderDocument')) {
      if (partial.tenderDocument) {
        const prepared = prepareDocument('tender', 'tender', partial.tenderDocument);
        if (prepared) {
          writePreparedDocumentSync(prepared);
          saveDocumentRow(prepared.values);
        }
      } else {
        db.prepare("DELETE FROM ai_evaluation_documents WHERE role = 'tender'").run();
      }
    }
    if (hasOwn(partial, 'bidDocument')) {
      if (partial.bidDocument) {
        const prepared = prepareDocument('bid', 'bid', partial.bidDocument);
        if (prepared) {
          writePreparedDocumentSync(prepared);
          saveDocumentRow(prepared.values);
        }
      } else {
        db.prepare("DELETE FROM ai_evaluation_documents WHERE role = 'bid'").run();
      }
    }

    // Framework
    if (hasOwn(partial, 'frameworkItems') || hasOwn(partial, 'frameworkExtractionStatus') || hasOwn(partial, 'frameworkInputSignature') || hasOwn(partial, 'frameworkError') || hasOwn(partial, 'frameworkUpdatedAt')) {
      saveFrameworkItem({
        status: partial.frameworkExtractionStatus || 'idle',
        items: partial.frameworkItems,
        inputSignature: partial.frameworkInputSignature,
        error: partial.frameworkError,
        updatedAt: partial.frameworkUpdatedAt,
      });
    }

    // Results
    if (hasOwn(partial, 'scoringResults') || hasOwn(partial, 'scoringStatus') || hasOwn(partial, 'scoringInputSignature') || hasOwn(partial, 'scoringError') || hasOwn(partial, 'scoringUpdatedAt')) {
      saveResultsItem({
        status: partial.scoringStatus,
        results: partial.scoringResults,
        inputSignature: partial.scoringInputSignature,
        error: partial.scoringError,
        updatedAt: partial.scoringUpdatedAt,
      });
    }

    // Report
    if (hasOwn(partial, 'report') || hasOwn(partial, 'reportInputSignature') || hasOwn(partial, 'reportGeneratedAt') || hasOwn(partial, 'reportUpdatedAt')) {
      saveReportItem({
        report: partial.report,
        inputSignature: partial.reportInputSignature,
        generatedAt: partial.reportGeneratedAt || now(),
        updatedAt: partial.reportUpdatedAt || now(),
      });
    }

    // Tasks
    for (const [field, type] of Object.entries(taskTypeMap)) {
      if (hasOwn(partial, field)) saveTask(type, partial[field]);
    }
  });

  function updateEvaluationWithoutReload(partial) {
    updateEvaluationTransaction(partial || {});
  }

  function updateEvaluation(partial) {
    updateEvaluationWithoutReload(partial);
  }

  function saveEvaluation(state) {
    return updateEvaluation(state || {});
  }

  // -----------------------------------------------------------------------
  // Clear
  // -----------------------------------------------------------------------

  function clearEvaluation() {
    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM ai_evaluation_tasks').run();
      db.prepare('DELETE FROM ai_evaluation_report').run();
      db.prepare('DELETE FROM ai_evaluation_results').run();
      db.prepare('DELETE FROM ai_evaluation_framework').run();
      db.prepare('DELETE FROM ai_evaluation_documents').run();
      db.prepare('DELETE FROM ai_evaluation_meta').run();
      ensureMetaRow();
    });
    transaction();

    // Clean up markdown files on disk (best-effort)
    try {
      fs.rmSync(aiEvaluationDir, { recursive: true, force: true });
    } catch (error) {
      console.warn('[ai-evaluation] 清理目录失败', error);
    }
    return { success: true, message: 'AI评标缓存已清空' };
  }

  // -----------------------------------------------------------------------
  // Import document
  // -----------------------------------------------------------------------

  async function importDocument(role, filePaths) {
    if (!fileService?.importAiEvaluationDocument) {
      throw new Error('文件导入服务尚未初始化');
    }
    const documentRole = role === 'bid' ? 'bid' : 'tender';
    const result = await fileService.importAiEvaluationDocument(documentRole, filePaths);
    const importedDocument = result?.file_content
      ? result
      : Array.isArray(result?.documents) && result.documents.length
        ? result.documents[0]
        : null;
    if (!result?.success || !importedDocument) {
      return { success: false, message: result?.message || '未导入文件' };
    }

    const markdown = String(importedDocument.file_content || '').trim();
    if (!markdown) {
      return { success: false, message: '未提取到有效 Markdown 内容，请检查文件内容' };
    }

    const documentId = documentRole === 'bid' ? 'bid' : 'tender';
    const fileName = importedDocument.file_name || (documentRole === 'bid' ? '投标文件' : '招标文件');
    const parserLabel = importedDocument.parser_label || undefined;
    const fallbackToLocal = Boolean(importedDocument.fallback_to_local);
    const timestamp = now();

    const prepared = prepareDocument(documentRole, documentId, {
      content: markdown,
      fileName,
      parserLabel,
      source: 'upload',
      importedAt: timestamp,
    });

    if (!prepared) {
      return { success: false, message: '文档内容为空' };
    }

    // Write markdown file synchronously then save row in a transaction
    writePreparedDocumentSync(prepared);
    const transaction = db.transaction(() => {
      clearEvaluationDownstream(documentId);
      saveDocumentRow(prepared.values);
      updateMeta({ step: 'documents' });
    });
    transaction();

    const documentLabel = documentRole === 'bid' ? '投标文件' : '招标文件';
    const messageParts = [`已解析${documentLabel}`];
    if (fallbackToLocal) messageParts.push('当前格式已自动使用本地解析');
    return { success: true, message: messageParts.join('，') };
  }

  function clearEvaluationDownstream(documentId) {
    // When a document changes, invalidate downstream data
    if (String(documentId) === 'tender') {
      db.prepare('DELETE FROM ai_evaluation_framework').run();
      db.prepare("DELETE FROM ai_evaluation_tasks WHERE type = 'ai-evaluation-framework-extraction'").run();
    }
    // Any document change invalidates scoring and report
    db.prepare('DELETE FROM ai_evaluation_results').run();
    db.prepare('DELETE FROM ai_evaluation_report').run();
    db.prepare("DELETE FROM ai_evaluation_tasks WHERE type IN ('ai-evaluation-framework-extraction', 'ai-evaluation-scoring')").run();
  }

  // -----------------------------------------------------------------------
  // Import from technical plan
  // -----------------------------------------------------------------------

  async function importTenderFromTechnicalPlan() {
    if (!technicalPlanStore?.readTenderMarkdown) {
      throw new Error('技术方案缓存接口尚未初始化');
    }
    const markdown = technicalPlanStore.readTenderMarkdown();
    if (!markdown.trim()) {
      return { success: false, message: '技术方案中暂无可读取的招标文件正文' };
    }
    const technicalPlan = technicalPlanStore.loadTechnicalPlan ? technicalPlanStore.loadTechnicalPlan() : {};
    const fileName = technicalPlan?.tenderFile?.fileName || '技术方案招标文件';
    const timestamp = now();

    const prepared = prepareDocument('tender', 'tender', {
      content: markdown,
      fileName,
      source: 'technical-plan',
      importedAt: timestamp,
    });

    if (!prepared) {
      return { success: false, message: '招标文件内容为空' };
    }

    writePreparedDocumentSync(prepared);
    const transaction = db.transaction(() => {
      clearEvaluationDownstream('tender');
      saveDocumentRow(prepared.values);
      updateMeta({ step: 'documents' });
    });
    transaction();
    return { success: true, message: '已从技术方案读取招标文件' };
  }

  async function importBidFromTechnicalPlan() {
    if (!technicalPlanStore?.readTenderMarkdown) {
      throw new Error('技术方案缓存接口尚未初始化');
    }
    // The technical plan store may expose a method to read generated plan markdown.
    // We try several possible method names.
    const readGenerated =
      technicalPlanStore.readGeneratedPlanMarkdown ||
      technicalPlanStore.readGeneratedMarkdown ||
      (() => '');

    const markdown = readGenerated.call(technicalPlanStore);
    if (!markdown.trim()) {
      return { success: false, message: '技术方案中暂无可读取的投标方案正文' };
    }
    const technicalPlan = technicalPlanStore.loadTechnicalPlan ? technicalPlanStore.loadTechnicalPlan() : {};
    const fileName = technicalPlan?.tenderFile?.fileName
      ? `${technicalPlan.tenderFile.fileName} 技术方案`
      : '技术方案投标文件';
    const timestamp = now();

    const prepared = prepareDocument('bid', 'bid', {
      content: markdown,
      fileName,
      source: 'technical-plan',
      importedAt: timestamp,
    });

    if (!prepared) {
      return { success: false, message: '投标文件内容为空' };
    }

    writePreparedDocumentSync(prepared);
    const transaction = db.transaction(() => {
      clearEvaluationDownstream('bid');
      saveDocumentRow(prepared.values);
      updateMeta({ step: 'documents' });
    });
    transaction();
    return { success: true, message: '已从技术方案读取投标文件' };
  }

  // -----------------------------------------------------------------------
  // Remove document
  // -----------------------------------------------------------------------

  async function removeDocument(role) {
    const documentRole = role === 'bid' ? 'bid' : 'tender';
    const documentId = documentRole === 'bid' ? 'bid' : 'tender';
    const row = db.prepare('SELECT * FROM ai_evaluation_documents WHERE document_id = ?').get(documentId);
    if (!row) {
      return { success: false, message: '未找到该文档' };
    }

    // Delete markdown file (best-effort)
    const filePath = resolveMarkdownPath(row, app);
    try {
      if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
    } catch (error) {
      console.warn('[ai-evaluation] 清理文档 Markdown 失败', error);
    }

    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM ai_evaluation_documents WHERE document_id = ?').run(documentId);
      clearEvaluationDownstream(documentId);
    });
    transaction();

    return { success: true, message: '已移除文档' };
  }

  // -----------------------------------------------------------------------
  // Read document markdown from disk
  // -----------------------------------------------------------------------

  function readDocumentMarkdown(documentId) {
    const row = db.prepare('SELECT * FROM ai_evaluation_documents WHERE document_id = ?').get(String(documentId));
    if (!row) return '';
    const filePath = resolveMarkdownPath(row, app);
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf-8');
  }

  // -----------------------------------------------------------------------
  // Initialize
  // -----------------------------------------------------------------------

  fs.mkdirSync(aiEvaluationDir, { recursive: true });

  // Create tables if they do not exist
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_evaluation_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      step TEXT NOT NULL DEFAULT 'documents',
      framework_extraction_status TEXT NOT NULL DEFAULT 'idle',
      scoring_status TEXT NOT NULL DEFAULT 'idle',
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_evaluation_documents (
      document_id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('tender', 'bid')),
      source TEXT NOT NULL DEFAULT 'upload',
      file_name TEXT,
      markdown_path TEXT,
      content_hash TEXT,
      content_chars INTEGER DEFAULT 0,
      parser_label TEXT,
      imported_at TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_evaluation_tasks (
      type TEXT PRIMARY KEY,
      task_id TEXT,
      status TEXT,
      progress INTEGER DEFAULT 0,
      stats_json TEXT,
      error TEXT,
      started_at TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_evaluation_framework (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL DEFAULT 'idle',
      items_json TEXT,
      input_signature TEXT,
      error TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_evaluation_results (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL DEFAULT 'idle',
      results_json TEXT,
      input_signature TEXT,
      error TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_evaluation_report (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      report_json TEXT,
      input_signature TEXT,
      generated_at TEXT,
      updated_at TEXT
    );
  `);

  ensureMetaRow();

  return {
    loadEvaluation,
    saveEvaluation,
    updateEvaluation,
    updateEvaluationWithoutReload,
    clearEvaluation,
    importDocument,
    importTenderFromTechnicalPlan,
    importBidFromTechnicalPlan,
    removeDocument,
    readDocumentMarkdown,
    saveTask,
    createFrameworkSignature,
    createScoringInputSignature,
  };
}

module.exports = {
  createAiEvaluationStore,
};