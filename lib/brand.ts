// Single source for the product name and public contact details. Rename the product here.
export const BRAND = {
  name: "InvoicePDF",
  tagline: "Invoices to accounting-ready data",
  description: "Process invoice PDFs in bulk, review the extracted values and export clean Excel or CSV files without manual data entry.",
  // shortcut: placeholder address on the reserved .example domain, replace before launch.
  supportEmail: "support@invoicepdf.example",
  // Used by the Terms, Privacy policy and DPA. shortcut: bracketed placeholders, fill in before taking customers.
  legal: {
    entity: "[Legal entity name]",
    address: "[Registered business address]",
    jurisdiction: "[Country or state of the governing law]",
    updated: "December 24, 2026",
  },
} as const;
