"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";
import { computeBonus, type BonusSettings } from "@/lib/deposit-bonus";

interface Profile {
  role: string;
  wallet_balance: number;
}

const TOPUP_AMOUNTS = [100, 300, 500, 1000];

export default function BillingPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [topupProvider, setTopupProvider] = useState<"bkash" | "paypal" | "stripe">("bkash");
  const [topupAmount, setTopupAmount] = useState<number | "">(""); // always stored in BDT
  const [topupBusy, setTopupBusy] = useState(false);
  const [walletMessage, setWalletMessage] = useState<string | null>(null);
  const [bdtPerUsd, setBdtPerUsd] = useState(125);
  const [offer, setOffer] = useState<BonusSettings | null>(null);

  async function load() {
    // Batch B part 1: own role + wallet balance from AdminBolt PG via a
    // purpose-built read route (identity from the session there, never
    // an id from the client), instead of the Supabase browser client.
    try {
      const res = await fetch("/api/dashboard/billing-profile");
      if (!res.ok) throw new Error("billing profile unavailable");
      setProfile((await res.json()) as Profile);
    } catch {
      setError("Could not load your wallet. Please try again.");
    }
  }

  useEffect(() => {
    load();
    fetch("/api/currency")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.bdt_per_usd) setBdtPerUsd(Number(data.bdt_per_usd));
      })
      .catch(() => {});
    fetch("/api/wallet/bonus-offer")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.enabled) setOffer({ enabled: true, minAmount: Number(data.minAmount), percent: Number(data.percent), maxBonus: Number(data.maxBonus) });
      })
      .catch(() => {});
    const params = new URLSearchParams(window.location.search);
    const walletStatus = params.get("wallet");
    if (walletStatus === "success") setWalletMessage("Wallet topped up successfully.");
    else if (walletStatus === "error") setWalletMessage("Top-up failed. Please try again.");
    else if (walletStatus === "cancelled") setWalletMessage("Top-up was cancelled.");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const topupAmountUsd = topupAmount ? Number((Number(topupAmount) / bdtPerUsd).toFixed(2)) : "";
  const isUsdProvider = topupProvider !== "bkash";
  const providerLabel = topupProvider === "paypal" ? "PayPal" : topupProvider === "stripe" ? "Stripe" : "bKash";
  const topupValid = typeof topupAmount === "number" && topupAmount >= 50 && topupAmount <= 50000;

  async function topUpWallet() {
    if (!topupValid) {
      setError("Minimum top-up is ৳50 (≈$" + (50 / bdtPerUsd).toFixed(2) + ").");
      return;
    }
    setTopupBusy(true);
    setError(null);
    const res = await fetch("/api/wallet/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: topupAmount, provider: topupProvider }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(typeof body.error === "string" ? body.error : "Could not start top-up.");
      setTopupBusy(false);
      return;
    }
    window.location.href = body.redirectUrl;
  }

  if (!profile) return <p className="text-muted">{error ?? "Loading…"}</p>;

  return (
    <div className="max-w-2xl">
      <h1 className="mb-6 font-display text-2xl font-medium">Billing</h1>
      <p className="mb-6 text-sm text-muted">
        No subscriptions — LinkLazy is free to join. Sellers list guest posts for free and only
        pay a commission on completed sales; buyers only pay when ordering or unlocking a site.
        This page is for topping up your wallet. To withdraw a seller balance or referral
        credit to bKash, go to{" "}
        <Link href="/dashboard/wallet" className="underline">
          Wallet
        </Link>
        .
      </p>

      {walletMessage && (
        <p className="mb-4 rounded-chip border border-line bg-white px-3 py-2 text-sm">{walletMessage}</p>
      )}

      <div className="max-w-md rounded-chip border border-line bg-white p-4">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="font-display text-lg font-medium">Wallet</h2>
          <Link href="/dashboard/wallet" className="text-sm text-brand-blue underline">
            View history
          </Link>
        </div>
        <p className="mb-3 text-sm text-muted">
          Load your wallet to pay per-site for listings owners have enabled for pay-per-view.
          Also used to pay out your earnings if you&apos;re a seller.
        </p>
        <div className="mb-3">
          <MetricChip label="Balance" value={profile.wallet_balance} tone="price" />
        </div>

        <p className="mb-2 text-sm font-medium">Pay with</p>
        <div className="mb-3 grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => setTopupProvider("bkash")}
            className={`rounded-chip border p-3 text-left ${topupProvider === "bkash" ? "border-brand-violet bg-brand-soft" : "border-line"}`}
          >
            <span className="block text-sm font-medium">bKash</span>
            <span className="block text-xs text-muted">Charged in BDT (৳)</span>
          </button>
          <button
            type="button"
            onClick={() => setTopupProvider("paypal")}
            className={`rounded-chip border p-3 text-left ${topupProvider === "paypal" ? "border-brand-violet bg-brand-soft" : "border-line"}`}
          >
            <span className="block text-sm font-medium">PayPal</span>
            <span className="block text-xs text-muted">Charged in USD ($)</span>
          </button>
          {process.env.NEXT_PUBLIC_STRIPE_ENABLED === "on" && (
            <button
              type="button"
              onClick={() => setTopupProvider("stripe")}
              className={`rounded-chip border p-3 text-left ${topupProvider === "stripe" ? "border-brand-violet bg-brand-soft" : "border-line"}`}
            >
              <span className="block text-sm font-medium">Card</span>
              <span className="block text-xs text-muted">Stripe · USD ($)</span>
            </button>
          )}
        </div>

        {offer && (
          <p className="mb-3 rounded-chip bg-brand-soft px-3 py-2 text-xs">
            Top up ৳{offer.minAmount.toLocaleString()} or more and get a {offer.percent}% bonus (up to ৳{offer.maxBonus.toLocaleString()}).
            The bonus can be spent on LinkLazy but not withdrawn.
            {typeof topupAmount === "number" && computeBonus(topupAmount, offer) > 0 && (
              <strong> You will get ৳{computeBonus(topupAmount, offer).toLocaleString()} extra.</strong>
            )}
          </p>
        )}
        <p className="mb-2 text-sm font-medium">Amount</p>
        <div className="mb-1 flex flex-wrap items-center gap-2">
          {TOPUP_AMOUNTS.map((amt) => (
            <Button
              key={amt}
              size="sm"
              variant={topupAmount === amt ? "primary" : "secondary"}
              onClick={() => setTopupAmount(amt)}
            >
              {isUsdProvider ? `$${(amt / bdtPerUsd).toFixed(2)}` : `৳${amt}`}
            </Button>
          ))}
          <input
            type="number"
            aria-label={isUsdProvider ? "Custom top-up amount in USD" : "Custom top-up amount in BDT"}
            min={isUsdProvider ? Number((50 / bdtPerUsd).toFixed(2)) : 50}
            max={isUsdProvider ? Number((50000 / bdtPerUsd).toFixed(2)) : 50000}
            step={isUsdProvider ? "0.01" : "1"}
            value={
              topupAmount === ""
                ? ""
                : isUsdProvider
                  ? topupAmountUsd
                  : topupAmount
            }
            onChange={(e) => {
              const raw = e.target.value ? Number(e.target.value) : "";
              if (raw === "") {
                setTopupAmount("");
              } else if (isUsdProvider) {
                setTopupAmount(Math.round(raw * bdtPerUsd));
              } else {
                setTopupAmount(Math.round(raw));
              }
            }}
            placeholder={isUsdProvider ? "Custom amount (USD)" : "Custom amount (BDT)"}
            className="w-40 rounded-chip border border-line px-3 py-1.5 text-sm outline-none focus:border-signal"
          />
        </div>
        {topupAmount !== "" && (
          <p className="mb-3 text-xs text-muted">
            {isUsdProvider
              ? `You'll be charged $${topupAmountUsd} on ${providerLabel} (≈৳${topupAmount} at today's rate).`
              : `You'll be charged ৳${topupAmount} on bKash.`}
          </p>
        )}
        <Button size="sm" onClick={topUpWallet} disabled={topupBusy || !topupValid}>
          {topupBusy
            ? "Redirecting…"
            : `Top up with ${providerLabel}`}
        </Button>
      </div>

      {error && <p className="mt-4 text-sm text-red-600">{error}</p>}
    </div>
  );
}
