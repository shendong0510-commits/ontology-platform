export default function ({ fauxAssistantMessage, fauxToolCall }) {
  const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  return [
    call("search_objects", {
      objectType: "GoodsReceiptLine",
      query: { filter: { property: "waybillLineId", op: "eq", value: "WL-001" }, select: ["receivedQuantity", "unit"] },
    }),
    context => {
      const result = context.messages.findLast(message => message.role === "toolResult");
      const ref = result?.details?.call ?? /\bc[1-9]\d*\b/u.exec(JSON.stringify(result?.content))?.[0];
      if (!ref) throw new Error("The receipt query returned no call reference.");
      const rows = JSON.parse(result.content[0].text).rows.map(row => row.row);
      const fields = ["receivedQuantity", "unit"];
      return call("submit_answer", {
        mode: "records", sources: [{ call: ref, rows, fields }],
        highlights: rows.map(row => ({ call: ref, row, fields })),
      });
    },
  ];
}
