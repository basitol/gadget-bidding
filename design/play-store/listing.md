# Google Play store listing (default, en-US)

Facts match the website (`packages/web`) and the app. Paste each block as it is.

## App name (30)

Gadgets Bidding

## Short description (80)

Live auctions for inspected phones, laptops and consoles from verified sellers.

## Full description (4000)

Gadgets Bidding is a live auction marketplace for phones, laptops, consoles and audio from verified Computer Village businesses in Lagos. You bid the price you want to pay, and every gadget is inspected before it reaches you.

How it works
• Find a gadget: browse live auctions or search for the model you want.
• Bid in real time. A bid in the final minute adds time, so nobody gets sniped.
• Set an auto-bid and we bid for you, one step at a time, up to your maximum.
• Some listings have a Buy now price if you don't want to wait.
• Win and pay within 24 hours by card, bank transfer, USSD or your wallet, all through Paystack.
• The seller drops the gadget at our Computer Village hub, and our team checks it matches the listing.
• Once it passes, we deliver it anywhere in Lagos, or you collect it.

Your money is protected
• Your payment is held in escrow. The seller is only paid after the gadget passes inspection and you confirm delivery.
• If it fails inspection, the order is cancelled and your money goes back to you.
• Something wrong after delivery? Report a problem within 48 hours and our team looks into it.

Verified sellers only
• Every seller is a registered business. We check their CAC details and owner ID before they can list.
• Every listing is reviewed. Our team checks the photos, grade and IMEI or serial number, and phones are checked against stolen and blocked device lists.

Fair bidding
• When you bid on an auction, ₦1,000 is held in your wallet as a commitment. It's released if you don't win.
• Watch auctions, save searches, and get alerts when you're outbid or an auction is ending.

For sellers
Registered Computer Village businesses can apply in the app with their CAC details and owner ID. List in minutes, let buyers bid it up, drop sold items at our hub around the corner, and get paid to your bank account once the buyer confirms. Payouts go out daily at 6 pm. A platform fee is charged only when an item sells. Add your store staff so they can list and handle orders for you.

Joining is free. You only pay for the gadget you win.

You must be 18 or older to use Gadgets Bidding.

Questions? Email support@gadgetsbidding.com or use in-app support.

## Graphics

| Asset | File | Spec |
| --- | --- | --- |
| App icon | `design/play-store/icon-512.png` | 512 × 512 PNG |
| Feature graphic | `design/play-store/feature-graphic-1024x500.png` | 1024 × 500 PNG |
| Phone screenshots | `design/play-store/screenshots/01-home.png` … `04-bid.png` (upload in that order) | 4 × 1080 × 1920 PNG (9:16), under 8 MB each |

### Retaking the screenshots

Taken 2026-12-02 on the iOS Simulator (iPhone 17 Pro) against the local backend, signed in as the QA buyer.

1. `psql -d gadget_bidding_dev -f design/play-store/demo-seed.sql` adds six demo auctions (marked `specifications->>'demo' = 'store'`; photos are files in `packages/backend/uploads`, local only). They end before the QA listings, so they come first.
2. `xcrun simctl status_bar <udid> override --time "9:41" --batteryState discharging --batteryLevel 100 --wifiBars 3 --cellularBars 4`.
3. Capture with `xcrun simctl io <udid> screenshot …`: Home; Explore scrolled so the grid fills the screen (tap another category and back to reload); the iPhone 12 Pro auction; its Place a bid screen with the box ticked (never submit).
4. Frame: crop the top 165 px (status bar), caption in Sora 500 70 px (#0B1220, second line #3366FF), screen card at 44 px radius on the brand gradient, rendered at 1080 × 1920 with headless Chrome.
5. `psql -d gadget_bidding_dev -f design/play-store/demo-clean.sql` and `xcrun simctl status_bar <udid> clear`.
