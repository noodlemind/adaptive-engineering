import { run } from './vercel.mjs';

export function beginsReview(request) {
  if (request.name === 'mcp') {
    return request.message?.method === 'tools/call' && request.message.params?.name === 'ae_review_prepare';
  }
  return request.name === 'bash' && /^ae\s+review(?:\s+prepare)?(?:\s+--[^;&|\n]+)?$/.test(request.args.command?.trim());
}

// A temporary index sees staged, unstaged and new files without disturbing the
// agent's index or invalidating a review. No grader or expected result enters the VM.
export async function capturePatch(vm, base) {
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid observation base');
  const script = `set -eu
    tmp=$(mktemp -d)
    trap 'rm -f "$tmp/index" "$tmp/index.lock"; rmdir "$tmp"' EXIT
    export GIT_INDEX_FILE="$tmp/index"
    git read-tree "$1"
    git add -N -- .
    git diff --no-ext-diff --binary "$1" --`;
  return Buffer.from(await run(vm, 'sh', ['-c', script, 'snapshot', base]));
}
