# RIFNA Confirm — WhatsApp Cloud API

This version adds the server-side WhatsApp flow for Shopify-created orders.

## Hostless environment variables

Add these in the **Production** environment (do not paste their values into chat):

- `WHATSAPP_ACCESS_TOKEN` — the System User access token generated in Meta Business Settings.
- `WHATSAPP_PHONE_NUMBER_ID` — the Phone Number ID shown in WhatsApp Manager / Meta API setup (not the visible phone number and not the WABA ID).
- `WHATSAPP_VERIFY_TOKEN` — the same private verify token already used when configuring the Meta webhook.
- `WHATSAPP_API_VERSION` — optional; defaults to `v27.0` to match the app's current Meta setup.
- `WHATSAPP_ORDER_TEMPLATE` — optional; defaults to `rifna_order_confirmation`.

Keep existing Shopify and database variables unchanged. After saving environment variables, deploy/rebuild the app.

## Meta template requirements

The approved Arabic Utility template must be named `rifna_order_confirmation` and contain three body placeholders in this order:

1. Customer name (`{{1}}`)
2. Order number (`{{2}}`)
3. Order total (`{{3}}`)

It must have exactly two **Quick reply** buttons in this order:

1. تأكيد الطلب
2. إلغاء الطلب

The server sends button payloads `RIFNA_CONFIRM:<order reference>` and `RIFNA_CANCEL:<order reference>`. The button order and type must match the template. The template must be approved by Meta before production sending.

## Webhook

Callback URL: `https://rifna-confirm.hostless.app/webhooks/whatsapp`

Subscribe the WhatsApp Business Account to the `messages` field. Keep the GET verification endpoint and POST message receiver at the same callback URL.

## Flow implemented

1. Shopify `orders/create` webhook imports a new order once.
2. After the order is saved, the app sends the approved confirmation template if a customer phone number exists.
3. A customer quick-reply webhook is matched to the order using its stored Shopify order ID.
4. The app updates the Shopify order tag first. Only after Shopify succeeds does it save the local status.
5. On confirmation, it sends a thank-you text reply. On cancellation, it updates the status/tag without sending the thank-you message.

WhatsApp send failures are logged and do not cause Shopify to retry and duplicate the imported order. Check Hostless Logs after the first controlled test.

## Important

- This code does not change Shopify payment or fulfillment status; it only adds the RIFNA status tag.
- Existing database orders are not deleted or re-imported.
- Manual/demo orders created from the dashboard are not automatically messaged; this flow currently targets new Shopify orders.
- Ensure customers have provided their phone number and opted in to receive WhatsApp messages. Use the approved template for business-initiated messages.
- The code has been syntax-checked locally, but live Meta/Shopify delivery must be verified with a controlled test order.
