// Stand-in for `claude -p --resume <id> --fork-session`: refuses any call that could write,
// and answers with the items of OUROBOROS_FAKE_FORK ({ items, repeated, cost, text }).
if (process.argv.includes('--version')) { console.log(`${process.env.OUROBOROS_FAKE_VERSION || '2.1.358'} (Claude Code)`); process.exit(0); }
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const after = (flag) => args[args.indexOf(flag) + 1];
  const readOnly = args.includes('--safe-mode') && after('--setting-sources') === '' && after('--permission-mode') === 'dontAsk'
    && after('--allowedTools') === 'Read,Grep,Glob' && args.includes('--no-session-persistence') && args.includes('--fork-session');
  const fake = JSON.parse(process.env.OUROBOROS_FAKE_FORK || '{"items":[]}');
  const ok = readOnly && prompt.startsWith('[Ouroboros background review]');
  process.stdout.write(JSON.stringify({
    is_error: !ok, num_turns: 1, total_cost_usd: fake.cost ?? 0.3,
    usage: { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 5 },
    result: ok ? fake.text ?? `Done.\n\`\`\`json\n${JSON.stringify({ items: fake.items || [], repeated: fake.repeated || [] })}\n\`\`\`` : 'unsafe call',
  }));
});
