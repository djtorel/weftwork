// Opt-in metadata for the working folder. See docs/DETECT.md.
import { parseArgs } from 'node:util';
import { projectContext } from './detect/context.ts';
import { printAnswer, readJsonObject } from './shared/cli-io.ts';
import { messageOf } from './shared/errors.ts';

try {
  const { values } = parseArgs({ options: {
    git: { type: 'boolean' }, tool: { type: 'string', multiple: true },
    flags: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('weftwork context [--git] [--tool NAME ...] [--flags]  (--flags reads {"help":"..."} on stdin)');
  } else {
    let help: string | undefined;
    if (values.flags) {
      const read = await readJsonObject();
      if (read.kind === 'refused' || typeof read.input.help !== 'string') throw new Error('expected a JSON object with a help string');
      help = read.input.help;
    }
    printAnswer(projectContext(process.cwd(), values.tool ?? [], values.git ?? false, help), 0);
  }
} catch (error) {
  printAnswer({ error: messageOf(error) }, 2);
}
