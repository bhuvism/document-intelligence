// USD per million input and output tokens: https://developers.cloudflare.com/workers-ai/platform/pricing/
const PRICES: Record<string, [input: number, output: number]> = {
  '@cf/cloudflare/clef-2': [0.24, 0],
  '@cf/cloudflare/clairic': [0.24, 0],
  '@cf/mistralai/mistral-small-3.1-24b-instruct': [0.351, 0.555],
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': [0.3, 1.2],
  '@cf/zai-org/glm-5.3': [1.4, 4.4],
};
export const USD_PER_NEURON = 0.011 / 1000;

/** An estimate from the public prices; 0 for a model that is not listed here. */
export function neuronsFor(model: string, tokensIn: number, tokensOut: number): number {
  const [input, output] = PRICES[model] ?? [0, 0];
  return (tokensIn * input + tokensOut * output) / 1_000_000 / USD_PER_NEURON;
}
