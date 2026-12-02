import type { Token } from "marked";

export const chartReplyGuidance = '飞书最终回复：有已核实的数值时，趋势优先用折线图、排名可用条形图，明细仍用表格。图前写一句结论；另起顶层 Markdown 代码块，语言标记 lark-chart，内容为 JSON，例如 {"type":"line","title":{"text":"每日数量"},"xField":"day","yField":"count","data":{"values":[{"day":"周一","count":12},{"day":"周二","count":18}]}}。用真实数据替换示例；bar 加 direction:"horizontal" 时 xField 为数值、yField 为类别；多条折线可加 seriesField。';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const label = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.length <= 120 && !/[\u0000-\u001f]/u.test(v);
const field = (v: unknown): v is string => label(v) && /^[\p{L}_][\p{L}\p{N}_]{0,47}$/u.test(v) && !(v in Object.prototype) && v !== "prototype";
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// Only opt-in top-level fences are interpreted. Never pass arbitrary VChart options to the client.
export function replyChart(token: Token): Record<string, unknown> | undefined {
  if (token.type !== "code" || token.lang !== "lark-chart" || token.text.length > 24_000) return;
  let spec: unknown;
  try { spec = JSON.parse(token.text); } catch { return; }
  if (!record(spec) || Object.keys(spec).some(k => !["type","title","data","xField","yField","seriesField","direction"].includes(k))) return;
  const { type, xField, yField, seriesField, title, direction, data } = spec;
  if ((type !== "line" && type !== "bar") || !field(xField) || !field(yField) || xField === yField) return;
  if (seriesField !== undefined && (!field(seriesField) || seriesField === xField || seriesField === yField)) return;
  if (title !== undefined && (!record(title) || !label(title.text))) return;
  if (direction !== undefined && (type !== "bar" || (direction !== "horizontal" && direction !== "vertical"))) return;
  if (!record(data) || !Array.isArray(data.values) || !data.values.length || data.values.length > 200) return;
  const [category, metric] = direction === "horizontal" ? [yField, xField] : [xField, yField];
  const values: Record<string, unknown>[] = [];
  for (const row of data.values) {
    if (!record(row) || !(label(row[category]) || number(row[category])) || !number(row[metric]) || (seriesField && !label(row[seriesField]))) return;
    values.push({ [category]: row[category], [metric]: row[metric], ...(seriesField && { [seriesField]: row[seriesField] }) });
  }
  return { tag: "chart", chart_spec: { type, xField, yField, ...(seriesField && { seriesField }), ...(direction && { direction }),
    ...(record(title) && { title: { text: title.text } }), data: { values } } };
}
