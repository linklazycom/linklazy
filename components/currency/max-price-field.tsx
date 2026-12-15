"use client";

import { useEffect, useRef, useState } from "react";
import { Field } from "@/components/ui/field";
import { useCurrency } from "./currency-provider";
import {
  bdtFilterToDisplay,
  displayFilterToBdt,
  maxPriceLabel,
} from "@/lib/browse-display";

/**
 * Browse max-price filter in the selected display currency.
 *
 * The submitted `price_max` stays canonical BDT (hidden input), so the
 * database filter, pagination and saved searches keep their existing
 * unit. In USD mode the visible input accepts dollars and converts at
 * the same rate Money uses; an existing BDT filter is shown converted
 * without changing the underlying value until the user edits it.
 */
export function MaxPriceField({ defaultValue }: { defaultValue?: string }) {
  const { currency, rate } = useCurrency();
  const [bdt, setBdt] = useState(defaultValue ?? "");
  const [display, setDisplay] = useState(defaultValue ?? "");
  const bdtRef = useRef(bdt);
  useEffect(() => {
    bdtRef.current = bdt;
  }, [bdt]);

  // Currency (localStorage) and rate (/api/currency) arrive after mount,
  // and the toggle can change currency later: re-render the same BDT
  // filter in the new unit. Typing does not trigger this, so decimals
  // being entered are never rewritten mid-edit.
  useEffect(() => {
    setDisplay(bdtFilterToDisplay(bdtRef.current, currency, rate));
  }, [currency, rate]);

  return (
    <>
      <Field
        id="price_max"
        type="number"
        min={0}
        step="any"
        label={maxPriceLabel(currency)}
        value={display}
        onChange={(event) => {
          setDisplay(event.target.value);
          setBdt(displayFilterToBdt(event.target.value, currency, rate));
        }}
      />
      <input type="hidden" name="price_max" value={bdt} />
    </>
  );
}
