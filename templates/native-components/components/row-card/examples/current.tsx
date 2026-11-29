import { RowCard } from "../RowCard";

export default function Example() {
  return (
    <RowCard current={true} data-component-variant="current" title="Уведомления" description="Настройки доставки" />
  );
}
