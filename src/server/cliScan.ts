import { ScannerRepository } from './liveScanner';

async function main() {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1];
  const mode = modeArg === 'ats' || modeArg === 'full' ? modeArg : 'quick';
  const trigger = process.env.SCAN_TRIGGER || 'cli';
  const repo = new ScannerRepository();
  const result = await repo.runLiveScan(mode, trigger);
  console.log('Scan complete:', JSON.stringify(result));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
