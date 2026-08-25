const { ipcMain } = require('electron');

function registerAiEvaluationIpc({ aiEvaluationStore, taskService }) {
  ipcMain.handle('ai-evaluation:load-state', () => aiEvaluationStore.loadEvaluation());
  ipcMain.handle('ai-evaluation:import-document', (_event, role, filePaths) => taskService.importAiEvaluationDocument(role, filePaths));
  ipcMain.handle('ai-evaluation:import-tender-from-technical-plan', () => taskService.importAiEvaluationTenderFromTechnicalPlan());
  ipcMain.handle('ai-evaluation:import-bid-from-technical-plan', () => taskService.importAiEvaluationBidFromTechnicalPlan());
  ipcMain.handle('ai-evaluation:remove-document', (_event, role) => taskService.removeAiEvaluationDocument(role));
  ipcMain.handle('ai-evaluation:update-state', (_event, partial) => aiEvaluationStore.updateEvaluationWithoutReload(partial));
  ipcMain.handle('ai-evaluation:clear', () => taskService.resetAiEvaluation());
  ipcMain.handle('ai-evaluation:cancel-task', (_event, taskType) => taskService.cancelAiEvaluationTask(taskType));
  ipcMain.handle('ai-evaluation:read-document-markdown', (_event, documentId) => aiEvaluationStore.readDocumentMarkdown(documentId));
}

module.exports = {
  registerAiEvaluationIpc,
};