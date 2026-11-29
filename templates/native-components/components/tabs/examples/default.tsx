import { Tabs } from "../Tabs";

export default function Example() {
  return (
    <Tabs data-component-variant="default" label="Вид" items={[
        { id: "list", label: "Список", panel: "Все записи" },
        { id: "summary", label: "Сводка", panel: "Итоги" },
      ]} />
  );
}
