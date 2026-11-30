package et.gov.insa.billing.pay;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Stub provider notification: "kbTransactionId=<uuid>&amp;amount=<decimal>&amp;currency=ETB&amp;status=SUCCESS|FAILED&amp;sig=<hex>".
 * sig = HMAC-SHA256(secret, "kbTransactionId|amount|currency|status"). Real adapters replace this class with the
 * provider's own format (for example Telebirr's encrypted notification) but keep the same checks.
 */
public final class Notification {

    public final UUID kbTransactionId;
    public final String amount;
    public final String currency;
    public final boolean success;

    private Notification(final UUID kbTransactionId, final String amount, final String currency, final boolean success) {
        this.kbTransactionId = kbTransactionId;
        this.amount = amount;
        this.currency = currency;
        this.success = success;
    }

    /** Parses and verifies the signature. Throws IllegalArgumentException on anything malformed or forged. */
    public static Notification parseAndVerify(final String body, final String secret) {
        final Map<String, String> f = new HashMap<>();
        for (final String pair : body.trim().split("&")) {
            final int i = pair.indexOf('=');
            if (i > 0) {
                f.put(pair.substring(0, i), pair.substring(i + 1));
            }
        }
        final String txId = f.get("kbTransactionId"), amount = f.get("amount"), currency = f.get("currency"), status = f.get("status"), sig = f.get("sig");
        if (txId == null || amount == null || currency == null || status == null || sig == null) {
            throw new IllegalArgumentException("missing field");
        }
        if (!"SUCCESS".equals(status) && !"FAILED".equals(status)) {
            throw new IllegalArgumentException("bad status");
        }
        final String expected = sign(secret, txId + "|" + amount + "|" + currency + "|" + status);
        if (!MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), sig.getBytes(StandardCharsets.UTF_8))) {
            throw new IllegalArgumentException("bad signature");
        }
        return new Notification(UUID.fromString(txId), amount, currency, "SUCCESS".equals(status));
    }

    public static String sign(final String secret, final String data) {
        try {
            final Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            final StringBuilder sb = new StringBuilder();
            for (final byte b : mac.doFinal(data.getBytes(StandardCharsets.UTF_8))) {
                sb.append(String.format("%02x", b));
            }
            return sb.toString();
        } catch (final Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
