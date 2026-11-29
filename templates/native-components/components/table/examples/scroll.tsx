import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "../Table";

export default function Example() {
  return (
    <Table responsive="scroll" data-component-variant="scroll" caption="План">
        <TableHeader><TableRow><TableHead scope="col">Этап</TableHead></TableRow></TableHeader>
        <TableBody><TableRow><TableCell mobileLabel="Этап">Проверка</TableCell></TableRow></TableBody>
      </Table>
  );
}
