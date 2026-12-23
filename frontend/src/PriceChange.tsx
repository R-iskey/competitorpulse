interface PriceChangeProps {
  from: string;
  to: string;
  percent?: number | null;
}

/** The old price is struck through, and the new one is marked like with a pen. */
export function PriceChange({ from, to, percent = null }: PriceChangeProps) {
  return (
    <span className="price-change">
      <del>
        <span className="visually-hidden">from </span>
        {from}
      </del>{" "}
      <ins>
        <span className="visually-hidden">to </span>
        {to}
      </ins>
      {percent !== null && (
        <span className="percent">
          {percent > 0 ? "▲" : "▼"} {Math.abs(percent)}%
        </span>
      )}
    </span>
  );
}
