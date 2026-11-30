package et.gov.insa.billing.pay;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.killbill.billing.catalog.api.Currency;
import org.killbill.billing.payment.api.TransactionType;
import org.killbill.billing.payment.plugin.api.PaymentPluginStatus;

/**
 * Provider-side view of each transaction, keyed by Kill Bill transaction id.
 * SPIKE ONLY: in memory, lost on restart. Production adapters must persist this in a plugin table.
 */
public class TransactionStore {

    public static final class Tx {
        public final UUID kbAccountId, kbPaymentId, kbTransactionId;
        public final TransactionType type;
        public final BigDecimal amount;
        public final Currency currency;
        public final String providerRef;
        public final long createdMillis = System.currentTimeMillis();
        public volatile PaymentPluginStatus status;

        Tx(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId, final TransactionType type,
           final BigDecimal amount, final Currency currency, final PaymentPluginStatus status) {
            this.kbAccountId = kbAccountId;
            this.kbPaymentId = kbPaymentId;
            this.kbTransactionId = kbTransactionId;
            this.type = type;
            this.amount = amount;
            this.currency = currency;
            this.status = status;
            this.providerRef = "PP-" + kbTransactionId;
        }
    }

    private final Map<UUID, Tx> byTransaction = new ConcurrentHashMap<>();

    /** Idempotent: a retried call for the same Kill Bill transaction returns the existing record. */
    public Tx create(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId, final TransactionType type,
                     final BigDecimal amount, final Currency currency, final PaymentPluginStatus status) {
        return byTransaction.computeIfAbsent(kbTransactionId,
                                             id -> new Tx(kbAccountId, kbPaymentId, kbTransactionId, type, amount, currency, status));
    }

    public Tx get(final UUID kbTransactionId) {
        return byTransaction.get(kbTransactionId);
    }

    public List<Tx> forPayment(final UUID kbPaymentId) {
        final List<Tx> out = new ArrayList<>();
        for (final Tx tx : byTransaction.values()) {
            if (tx.kbPaymentId.equals(kbPaymentId)) {
                out.add(tx);
            }
        }
        out.sort((a, b) -> Long.compare(a.createdMillis, b.createdMillis));
        return out;
    }

    /**
     * Moves PENDING to a final status exactly once. Returns true only for the caller that made the change,
     * so a duplicate or late notification can never credit twice (PAY-5, PAY-6).
     */
    public boolean finalizeOnce(final Tx tx, final PaymentPluginStatus finalStatus) {
        synchronized (tx) {
            if (tx.status != PaymentPluginStatus.PENDING) {
                return false;
            }
            tx.status = finalStatus;
            return true;
        }
    }
}
