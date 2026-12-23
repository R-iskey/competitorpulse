// Writes 6,000 competitors with two versions each. The price differs between the versions.
import { mkdirSync, writeFileSync } from "node:fs";

const COUNT = Number(process.env.COUNT ?? 6000);
const folder = new URL(".fixtures/", import.meta.url);

const competitors = Object.fromEntries(
  Array.from({ length: COUNT }, (_, index) => {
    const listing = {
      title: `Company ${index}`,
      tagline: `Tools for teams like number ${index}`,
      price: { amount: 20 + (index % 80), currency: "USD", period: "month" },
      description: "Plans, reports & reminders in one place.",
    };
    const cheaper = { ...listing, price: { ...listing.price, amount: listing.price.amount - 5 } };
    return [`company-${index}`, [listing, cheaper]];
  }),
);
mkdirSync(folder, { recursive: true });
writeFileSync(new URL("listings.json", folder), JSON.stringify({ competitors }));
console.log(`Wrote ${COUNT} competitors`);
