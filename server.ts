import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { ScannerRepository } from './src/server/liveScanner';
import { generateGitHubWorkflows } from './src/scanner/workflows';
import { nextScheduledRunUtc } from './src/scanner/scoring';

const PORT = 3000;
const app = express();
app.use(express.json({ limit: '128kb' }));

const repo = new ScannerRepository();

// Automatic 12-hour background scheduler (aligned to 00:30 & 12:30 UTC)
let schedulerTimer: NodeJS.Timeout | null = null;

function scheduleNext12hRun() {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  const boot = repo.getBootstrap();
  if (!boot.status.auto_schedule_enabled) return;

  const nextRun = nextScheduledRunUtc(new Date());
  const delayMs = Math.max(60_000, nextRun.getTime() - Date.now());
  // Cap single setTimeout safely below 2^31-1
  const safeDelay = Math.min(delayMs, 12 * 3_600_000);
  schedulerTimer = setTimeout(async () => {
    try {
      await repo.runLiveScan('quick', 'schedule_12h');
    } catch {
      // Errors are captured inside scanner progress/status
    } finally {
      scheduleNext12hRun();
    }
  }, safeDelay);
  schedulerTimer.unref?.();
}

scheduleNext12hRun();

// --- API Routes ---
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, scheduler: repo.getBootstrap().status.auto_schedule_enabled });
});

app.get('/api/bootstrap', (_req, res) => {
  res.json(repo.getBootstrap());
});

app.get('/api/scan/progress', (_req, res) => {
  res.json(repo.progress);
});

app.post('/api/scan', (req, res) => {
  const modeRaw = req.body?.mode;
  const mode = modeRaw === 'ats' || modeRaw === 'full' ? modeRaw : 'quick';
  if (repo.progress.running) {
    res.status(409).json({ error: 'A scan is already running.', progress: repo.progress });
    return;
  }
  // Launch asynchronously so client can poll live phase progress
  void repo.runLiveScan(mode, 'manual');
  res.status(202).json({ accepted: true, mode, progress: repo.progress });
});

app.post('/api/rescore', (_req, res) => {
  const updated = repo.rescore();
  res.json(updated);
});

app.post('/api/config/scoring', (req, res) => {
  const body = req.body || {};
  const patch: {
    remote_only?: boolean;
    tool_points?: Partial<Record<'SAS' | 'SQL' | 'Python' | 'Excel', number>>;
    threshold?: number;
    credit_threshold?: number;
  } = {};

  if (typeof body.remote_only === 'boolean') {
    patch.remote_only = body.remote_only;
  }
  if (typeof body.threshold === 'number' && Number.isFinite(body.threshold)) {
    if (body.threshold < 30 || body.threshold > 90) {
      res.status(400).json({ error: 'Threshold must be between 30 and 90.' });
      return;
    }
    patch.threshold = body.threshold;
  }
  if (typeof body.credit_threshold === 'number' && Number.isFinite(body.credit_threshold)) {
    if (body.credit_threshold < 30 || body.credit_threshold > 90) {
      res.status(400).json({ error: 'Credit risk cut-off must be between 30 and 90.' });
      return;
    }
    patch.credit_threshold = body.credit_threshold;
  }
  if (body.tool_points && typeof body.tool_points === 'object') {
    const allowedKeys = ['SAS', 'SQL', 'Python', 'Excel'] as const;
    const tp: Partial<Record<'SAS' | 'SQL' | 'Python' | 'Excel', number>> = {};
    for (const k of allowedKeys) {
      const val = body.tool_points[k];
      if (val !== undefined) {
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 15) {
          res.status(400).json({ error: `Tool weight for ${k} must be between 0 and 15.` });
          return;
        }
        tp[k] = val;
      }
    }
    patch.tool_points = tp;
  }

  const updated = repo.updateScoringAndRescore(patch);
  res.json(updated);
});

app.post('/api/schedule', (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') {
    res.status(400).json({ error: 'Expected boolean field "enabled".' });
    return;
  }
  const status = repo.setAutoSchedule(req.body.enabled);
  scheduleNext12hRun();
  res.json({ status });
});

app.get('/api/workflows', (_req, res) => {
  const cfg = repo.getConfig();
  res.json(generateGitHubWorkflows(cfg));
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Remote Credit Risk Analytics Radar listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
