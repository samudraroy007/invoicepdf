# Accuracy checker

Scores the app's own extraction (`lib/extract.ts`) against answers written by hand. Everything stays in `accuracy/`, which
git ignores. Only `--ai` sends bills anywhere: to the paid AI provider, under the same privacy rules as production.

1. Make a folder called `accuracy` in the project and put bills in it: `bill1.pdf`, `bill2.jpg`, and so on.
2. For each bill, write a file with the same name ending in `.json`:

   ```json
   {
     "supplierName": "Sharma Traders",
     "invoiceNumber": "ST/2026/118",
     "invoiceDate": "2026-12-25",
     "total": 1180,
     "taxAmount": 180,
     "supplierTaxId": "27ABCDE1234F1Z5",
     "lineItems": [
       { "description": "Steel rod 12mm", "quantity": 10, "unitPrice": 100, "lineTotal": 1000 }
     ]
   }
   ```

   Leave a field out to skip it. Write `null` when the bill doesn't show it: the app must then find nothing.

3. `npm run accuracy` shows how many bills it found and the estimated cost. It sends nothing to AI.
4. `npm run accuracy -- --free` scores the basic reader (no AI, no cost).
5. `npm run accuracy -- --ai` scores the real AI reading. This costs money.

Marking: amounts must match to the cent; names ignore capitals, spaces and punctuation; a line item counts only if every
value you wrote for it matches, and extra lines count against the score. A bill the reader fails on scores zero.
