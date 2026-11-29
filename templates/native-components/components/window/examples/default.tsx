import { Settings } from "lucide-react";
import { Window } from "../Window";

export default function Example() {
  return (
    <Window data-component-variant="default" title="Настройки" icon={<Settings aria-hidden="true" size={18} />}>Параметры проекта</Window>
  );
}
