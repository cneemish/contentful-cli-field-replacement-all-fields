const readline = require('node:readline/promises');
const process = require('node:process');

class Prompt {
  constructor() {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
  }

  async ask(label, { required = true, defaultValue } = {}) {
    while (true) {
      const suffix = defaultValue !== undefined ? ` [${defaultValue}]` : '';
      const answerRaw = await this.rl.question(`${label}${suffix}: `);
      const answer = answerRaw.trim();

      if (answer.length > 0) {
        return answer;
      }

      if (defaultValue !== undefined) {
        return String(defaultValue);
      }

      if (!required) {
        return '';
      }

      console.log('Value is required. Please try again.');
    }
  }

  async confirm(label, { defaultYes = true } = {}) {
    const defaultHint = defaultYes ? 'Y/n' : 'y/N';

    while (true) {
      const answer = (await this.rl.question(`${label} (${defaultHint}): `)).trim().toLowerCase();

      if (!answer) {
        return defaultYes;
      }

      if (answer === 'y' || answer === 'yes') {
        return true;
      }

      if (answer === 'n' || answer === 'no') {
        return false;
      }

      console.log('Please reply with y or n.');
    }
  }

  async chooseOne(label, options, { toLabel } = {}) {
    if (!Array.isArray(options) || options.length === 0) {
      throw new Error('chooseOne requires at least one option.');
    }

    console.log(`\n${label}`);
    options.forEach((option, index) => {
      const rendered = toLabel ? toLabel(option, index) : String(option);
      console.log(`  ${index + 1}. ${rendered}`);
    });

    while (true) {
      const answer = (await this.rl.question('Select a number: ')).trim();
      const selected = Number.parseInt(answer, 10);

      if (Number.isInteger(selected) && selected >= 1 && selected <= options.length) {
        return options[selected - 1];
      }

      console.log(`Please choose a number between 1 and ${options.length}.`);
    }
  }

  async chooseMany(label, options, { toLabel } = {}) {
    if (!Array.isArray(options) || options.length === 0) {
      throw new Error('chooseMany requires at least one option.');
    }

    console.log(`\n${label}`);
    options.forEach((option, index) => {
      const rendered = toLabel ? toLabel(option, index) : String(option);
      console.log(`  ${index + 1}. ${rendered}`);
    });
    console.log("  Enter 'all' for every option, comma-separated numbers (e.g. 1,3), or ranges (e.g. 1-3).");

    while (true) {
      const raw = (await this.rl.question('Select: ')).trim().toLowerCase();
      if (!raw) {
        console.log('Please enter a selection.');
        continue;
      }

      if (raw === 'all' || raw === '*') {
        return options.slice();
      }

      const indices = new Set();
      let invalid = false;

      for (const token of raw.split(',').map((t) => t.trim()).filter(Boolean)) {
        const rangeMatch = token.match(/^(\d+)-(\d+)$/);
        if (rangeMatch) {
          const start = Number.parseInt(rangeMatch[1], 10);
          const end = Number.parseInt(rangeMatch[2], 10);
          if (start < 1 || end < 1 || start > options.length || end > options.length || start > end) {
            invalid = true;
            break;
          }
          for (let i = start; i <= end; i += 1) {
            indices.add(i - 1);
          }
        } else {
          const n = Number.parseInt(token, 10);
          if (!Number.isInteger(n) || n < 1 || n > options.length) {
            invalid = true;
            break;
          }
          indices.add(n - 1);
        }
      }

      if (invalid || indices.size === 0) {
        console.log(`Please enter valid selections between 1 and ${options.length}.`);
        continue;
      }

      return [...indices].sort((a, b) => a - b).map((i) => options[i]);
    }
  }

  close() {
    this.rl.close();
  }
}

module.exports = {
  Prompt,
};
