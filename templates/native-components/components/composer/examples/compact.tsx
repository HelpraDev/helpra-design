import { useState } from "react";
import { Composer } from "../Composer";

export default function Example() {
  const [message, setMessage] = useState("");
  return (
    <>
        <Composer compact={true} data-component-variant="compact" label="Сообщение" onSend={setMessage} />
        <output aria-live="polite">{message}</output>
      </>
  );
}
