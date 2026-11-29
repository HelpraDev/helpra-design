import "../styles.css";
import type {
  HTMLAttributes,
  ReactNode,
  TableHTMLAttributes,
  TdHTMLAttributes,
  ThHTMLAttributes
} from "react";
import { cx } from "../class-names";

export type TableCellAlign = "left" | "center" | "right";
export type TableResponsiveMode = "scroll" | "stack";

export interface TableProps extends TableHTMLAttributes<HTMLTableElement> {
  readonly caption?: ReactNode;
  readonly dense?: boolean;
  readonly responsive?: TableResponsiveMode;
  readonly wrapperClassName?: string;
}

export interface TableHeadProps extends ThHTMLAttributes<HTMLTableCellElement> {
  readonly textAlign?: TableCellAlign;
}

export interface TableCellProps extends TdHTMLAttributes<HTMLTableCellElement> {
  readonly mobileLabel?: string;
  readonly textAlign?: TableCellAlign;
}

export function Table({
  caption,
  children,
  className,
  dense = false,
  responsive = "scroll",
  wrapperClassName,
  ...props
}: TableProps) {
  return (
    <div className={cx("helpra-table-wrap", wrapperClassName)}>
      <table
        className={cx(
          "helpra-table",
          dense && "helpra-table--dense",
          `helpra-table--responsive-${responsive}`,
          className
        )}
        {...props}
      >
        {caption ? <caption>{caption}</caption> : null}
        {children}
      </table>
    </div>
  );
}

export function TableHeader({ children, className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return (
    <thead className={cx("helpra-table__header", className)} {...props}>
      {children}
    </thead>
  );
}

export function TableBody({ children, className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return (
    <tbody className={cx("helpra-table__body", className)} {...props}>
      {children}
    </tbody>
  );
}

export function TableRow({ children, className, ...props }: HTMLAttributes<HTMLTableRowElement>) {
  return (
    <tr className={cx("helpra-table__row", className)} {...props}>
      {children}
    </tr>
  );
}

export function TableHead({ children, className, textAlign = "left", ...props }: TableHeadProps) {
  return (
    <th className={cx("helpra-table__cell", "helpra-table__head", `is-${textAlign}`, className)} {...props}>
      {children}
    </th>
  );
}

export function TableCell({ children, className, mobileLabel, textAlign = "left", ...props }: TableCellProps) {
  return (
    <td className={cx("helpra-table__cell", `is-${textAlign}`, className)} data-mobile-label={mobileLabel} {...props}>
      {children}
    </td>
  );
}
