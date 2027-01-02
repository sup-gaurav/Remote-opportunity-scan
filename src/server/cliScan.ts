import fs from 'node:fs';
import path from 'node:path';
import { ScannerRepository, type BatchScanOutput } from './liveScanner';

function getArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

async function main() {
  const modeArg = getArg('mode');
  const mode = modeArg === 'ats' || modeArg === 'fast' || modeArg === 'full' ? modeArg : 'quick';
  const trigger = process.env.SCAN_TRIGGER || 'cli';
  const batchArg = getArg('batch');
  const totalBatchesArg = Number(getArg('total-batches') || '3');
  const outputArg = getArg('output');
  const mergeDirArg = getArg('merge-dir');

  const repo = new ScannerRepository();

  if (process.argv.includes('--rescore')) {
    const res = repo.rescore();
    const stats = res.rescore_stats;
    console.log('Rescore complete:', JSON.stringify(stats));
    return;
  }

  if (mergeDirArg) {
    const mergeDir = path.resolve(process.cwd(), mergeDirArg);
    const files = fs.existsSync(mergeDir)
      ? fs.readdirSync(mergeDir).filter((f) => f.endsWith('.json')).sort()
      : [];
    const outputs: BatchScanOutput[] = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(mergeDir, file), 'utf-8');
        const parsed = JSON.parse(raw) as BatchScanOutput;
        if (parsed && parsed.batch && Array.isArray(parsed.observations)) {
          outputs.push(parsed);
        }
      } catch (err) {
        console.warn(`Skipping unreadable batch artifact ${file}:`, err);
      }
    }
    if (outputs.length === 0) {
      throw new Error(`No valid batch JSON files found in ${mergeDir}`);
    }
    const merged = repo.mergeBatchResults(outputs, mode, trigger);
    console.log('Merge complete:', JSON.stringify(merged));
    return;
  }

  if (batchArg) {
    const totalBatches = Number.isFinite(totalBatchesArg) && totalBatchesArg >= 1 ? Math.floor(totalBatchesArg) : 3;
    const batchNum = Number(batchArg);
    if (!Number.isInteger(batchNum) || batchNum < 1 || batchNum > totalBatches) {
      throw new Error(`Invalid --batch=${batchArg}. Expected integer between 1 and ${totalBatches}.`);
    }
    const out = await repo.runBatchScan(batchNum, totalBatches, mode, trigger);
    if (outputArg) {
      const outPath = path.resolve(process.cwd(), outputArg);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(out), 'utf-8');
      console.log(`Batch ${batchNum} output written to ${outPath} (${out.observations.length} observations)`);
    } else {
      console.log(`Batch ${batchNum} summary:`, JSON.stringify(out.batch));
    }
    return;
  }

  const result = await repo.runLiveScan(mode, trigger);
  console.log('Scan complete:', JSON.stringify(result));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
