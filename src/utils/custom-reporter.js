import path from 'path';
import {log} from "./common";

const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  yellow: '\x1b[33m',
  white: '\x1b[97m',
  green: '\x1b[32m',
  brightGreen: '\x1b[92m',
  red: '\x1b[31m',
  brightRed: '\x1b[91m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

const STATUS_CONFIG = {
  passed: { icon: '✓', color: COLORS.brightGreen },
  failed: { icon: '✗', color: COLORS.brightRed },
  timedOut: { icon: '⏱', color: COLORS.cyan },
  skipped: { icon: '○', color: COLORS.gray },
  default: { icon: '●', color: COLORS.reset },
};

class CustomConsoleReporter {
  constructor() {
    this.testResults = new Map(); // Track final results by test ID
    this.startTime = Date.now();
  }

  onBegin() {
    this.startTime = Date.now();
  }

  onTestBegin(test) {
    const retryCount = test.results.length - 1;
    const prefix = retryCount > 0
      ? `${COLORS.cyan}▶▶ Retry ${retryCount}:${COLORS.reset}`
      : '▶ Starting:';

    console.log(`\n===== ${prefix} ${this.#formatTestInfo(test)} =====`);
  }

  onStepBegin(test, result, step) {
    if (step.category === 'test.step') {
      log(` = TestStep ${this.#formatTestInfo(test)} - ${step.title} =====`);
    }
  }

  onTestEnd(test, result) {
    const status = result.status.toUpperCase();
    const duration = this.#formatDuration(result.duration);
    const retryCount = result.retry;

    // Store/update the latest result for this test (overwrites previous retries)
    this.testResults.set(test.id, {
      status: result.status,
      duration: result.duration
    });

    const config = STATUS_CONFIG[result.status] || STATUS_CONFIG.default;
    const { icon, color } = config;

    const prefix = retryCount > 0
      ? `${COLORS.cyan} ${icon} Retry ${retryCount}:${COLORS.reset}`
      : `${color}${icon} Finished:${COLORS.reset}`;

    console.log(`===== ${prefix} ${this.#formatTestInfo(test)} - ${color}[${status}]${COLORS.reset} ${duration} =====\n`);
  }

  onEnd() {
    if (this.testResults.size === 0) return;
    this.#printSummaryBox();
  }

  // --- Private Helper Methods ---

  #formatTestInfo(test) {
    const relativePath = path.relative(process.cwd(), test.location.file)
        .replace(/^src\/tests\//, '')
        .replace(/\.spec\.ts$/, '');
    const testPath = `${COLORS.yellow}${relativePath}${COLORS.reset}`;
    const testName = `${COLORS.bold}${test.title}${COLORS.reset}`;

    return `${testPath} - ${testName}`;
  }

  #formatDuration(ms) {
    const totalSeconds = ms / 1000;
    if (totalSeconds >= 60) {
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = Math.floor(totalSeconds % 60);
      return `${minutes}:${seconds.toString().padStart(2, '0')}s`;
    }
    return totalSeconds.toFixed(2) + 's';
  }

  #calculateStats() {
    const stats = { total: 0 };
    let totalDuration = 0;

    for (const testResult of this.testResults.values()) {
      stats[testResult.status] = (stats[testResult.status] || 0) + 1;
      stats.total++;
      totalDuration += testResult.duration;
    }

    return { stats, totalDuration };
  }

  #printSummaryBox() {
    const { stats, totalDuration } = this.#calculateStats();
    const sumDurationSec = this.#formatDuration(totalDuration);
    const actualDurationSec = this.#formatDuration(Date.now() - this.startTime);

    console.log('\n╔════════════════════════════════════════════════════════════╗');
    console.log(`║${COLORS.bold}                      TEST SUMMARY                          ${COLORS.reset}║`);
    console.log('╠════════════════════════════════════════════════════════════╣');
    console.log(`║  Total Tests:      ${COLORS.white}${String(stats.total).padEnd(40)}${COLORS.reset}║`);

    // Print status lines in a defined order
    const statusOrder = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'];
    const statusLabels = {
      passed: { label: '✓ Passed:', spaces: '         ', color: COLORS.brightGreen },
      failed: { label: '✗ Failed:', spaces: '         ', color: COLORS.brightRed },
      timedOut: { label: '⏱ Timed Out:', spaces: '      ', color: COLORS.cyan },
      skipped: { label: '○ Skipped:', spaces: '        ', color: COLORS.gray },
      interrupted: { label: '● Interrupted:', spaces: '    ', color: COLORS.reset },
    };

    for (const status of statusOrder) {
      if (stats[status] > 0) {
        const config = statusLabels[status];
        console.log(`║  ${config.color}${config.label}${COLORS.reset}${config.spaces}${config.color}${String(stats[status]).padEnd(40)}${COLORS.reset}║`);
      }
    }

    // Print any unknown statuses that might be added by Playwright in the future
    const knownStatuses = new Set([...statusOrder, 'total']);
    for (const [status, count] of Object.entries(stats)) {
      if (!knownStatuses.has(status) && count > 0) {
        const label = `● ${status.charAt(0).toUpperCase() + status.slice(1)}:`;
        console.log(`║  ${label.padEnd(18)}${String(count).padEnd(40)}║`);
      }
    }

    console.log('╠════════════════════════════════════════════════════════════╣');
    console.log(`║  Sum Duration:     ${COLORS.yellow}${sumDurationSec.padEnd(40)}${COLORS.reset}║`);
    console.log(`║  Actual Duration:  ${COLORS.yellow}${actualDurationSec.padEnd(40)}${COLORS.reset}║`);
    console.log('╚════════════════════════════════════════════════════════════╝\n');
  }
}

export default CustomConsoleReporter;
