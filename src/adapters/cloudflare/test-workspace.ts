import { readExcelCells } from "../../core/excel-cells.js";
import { buildExcelDocument } from "../../core/excel-document.js";
import { TEST_SUITE } from "../../core/test-workspace-protocol.js";

const LONG_TEST_DELAY_MS = 50_000;

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const long = url.pathname === "/run-long";
    if (request.method !== "POST" || (url.pathname !== "/run" && !long) || url.search) {
      return new Response(null, { status: 404 });
    }
    if (request.body) {
      const reader = request.body.getReader();
      const { done } = await reader.read();
      if (!done) {
        await reader.cancel().catch(() => undefined);
        return new Response(null, { status: 404 });
      }
    }
    if (long) await new Promise<void>(resolve => setTimeout(resolve, LONG_TEST_DELAY_MS));
    const workbook = new Uint8Array(buildExcelDocument({ name: "Проверка", rows: [[1.5, "007"]] }));
    const read = readExcelCells(workbook, { addresses: ["A1", "B1"] });
    return Response.json({
      suite: TEST_SUITE,
      run: crypto.randomUUID(),
      results: [read?.cells[0]?.value === "1,5", read?.cells[1]?.value === '"007"', read?.sheet === "Проверка"],
    });
  },
};
