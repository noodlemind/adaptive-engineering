export function deliveryReceipt(output, nativeTool) {
  const text = Array.isArray(output) && output.length === 1 ? output[0]?.text : output;
  if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return {};
  let result;
  try { result = JSON.parse(text); } catch { return {}; }
  if (result.step === 'orient') return { deliveryStep: 'orient' };
  if ((result.step === 'implement' || nativeTool === 'mcp__ae__ae_plan_new') && result.started === true && result.gate?.pass === true) return { deliveryStep: 'implement' };
  if (result.status === 'ok' && result.terminal === true && result.verify?.outcome === 'passed'
    && result.compound?.pass === true && result.completed?.ok === true) return { deliveryStep: 'finish' };
  return {};
}
