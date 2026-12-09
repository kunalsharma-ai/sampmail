/** Rupees from paise, Indian digit grouping: 124500 → ₹1,245; 146910 → ₹1,469.10. */
export const inr = (paise: number) => "₹" + (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
