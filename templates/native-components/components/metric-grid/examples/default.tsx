import { MetricGrid } from "../MetricGrid";

export default function Example() {
  return (
    <MetricGrid data-component-variant="default" title="Сводка" description="За неделю" metrics={[{ label: "Готово", value: "8", detail: "из 10" }]} />
  );
}
