import { Button } from "../../button/Button";
import { useState } from "react";
import { Modal } from "../Modal";

export default function Example() {
  const [open, setOpen] = useState(true);
  return (
    <>
        <Button variant="secondary" onClick={() => setOpen(true)}>Открыть окно</Button>
        <Modal data-component-variant="default" open={open} heading="Параметры" onClose={() => setOpen(false)}>Настройки вида</Modal>
      </>
  );
}
