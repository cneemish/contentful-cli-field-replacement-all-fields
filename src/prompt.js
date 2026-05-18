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

  close() {
    this.rl.close();
  }
}

module.exports = {
  Prompt,
};
