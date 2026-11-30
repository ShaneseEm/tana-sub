package et.gov.insa.billing.pay;

import java.math.BigDecimal;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.joda.time.DateTime;
import org.killbill.billing.catalog.api.Currency;
import org.killbill.billing.payment.api.PaymentMethodPlugin;
import org.killbill.billing.payment.api.PluginProperty;
import org.killbill.billing.payment.api.TransactionType;
import org.killbill.billing.payment.plugin.api.GatewayNotification;
import org.killbill.billing.payment.plugin.api.HostedPaymentPageFormDescriptor;
import org.killbill.billing.payment.plugin.api.PaymentPluginStatus;
import org.killbill.billing.payment.plugin.api.PaymentTransactionInfoPlugin;

/**
 * Plain implementations of the Kill Bill plugin value interfaces. Kept local on purpose: Kill Bill does not export
 * the plugin framework's helper classes to plugins at runtime, and this keeps the bundle dependency-free.
 */
final class Models {

    private Models() {}

    static final class TxInfo implements PaymentTransactionInfoPlugin {
        private final TransactionStore.Tx tx;
        TxInfo(final TransactionStore.Tx tx) { this.tx = tx; }
        @Override public UUID getKbPaymentId() { return tx.kbPaymentId; }
        @Override public UUID getKbTransactionPaymentId() { return tx.kbTransactionId; }
        @Override public TransactionType getTransactionType() { return tx.type; }
        @Override public BigDecimal getAmount() { return tx.amount; }
        @Override public Currency getCurrency() { return tx.currency; }
        @Override public DateTime getCreatedDate() { return new DateTime(tx.createdMillis); }
        @Override public DateTime getEffectiveDate() { return new DateTime(tx.createdMillis); }
        @Override public PaymentPluginStatus getStatus() { return tx.status; }
        @Override public String getGatewayError() { return null; }
        @Override public String getGatewayErrorCode() { return null; }
        @Override public String getFirstPaymentReferenceId() { return tx.providerRef; }
        @Override public String getSecondPaymentReferenceId() { return null; }
        @Override public List<PluginProperty> getProperties() { return Collections.emptyList(); }
    }

    static final class Ack implements GatewayNotification {
        private final UUID kbPaymentId;
        Ack(final UUID kbPaymentId) { this.kbPaymentId = kbPaymentId; }
        @Override public UUID getKbPaymentId() { return kbPaymentId; }
        @Override public int getStatus() { return 200; }
        @Override public String getEntity() { return "OK"; }
        @Override public Map<String, List<String>> getHeaders() { return Collections.emptyMap(); }
        @Override public List<PluginProperty> getProperties() { return Collections.emptyList(); }
    }

    static final class Checkout implements HostedPaymentPageFormDescriptor {
        private final UUID kbAccountId;
        private final String url;
        Checkout(final UUID kbAccountId, final String url) { this.kbAccountId = kbAccountId; this.url = url; }
        @Override public UUID getKbAccountId() { return kbAccountId; }
        @Override public String getFormMethod() { return "GET"; }
        @Override public String getFormUrl() { return url; }
        @Override public List<PluginProperty> getFormFields() { return Collections.emptyList(); }
        @Override public List<PluginProperty> getProperties() { return Collections.emptyList(); }
    }

    static final class Method implements PaymentMethodPlugin {
        private final UUID kbPaymentMethodId;
        Method(final UUID kbPaymentMethodId) { this.kbPaymentMethodId = kbPaymentMethodId; }
        @Override public UUID getKbPaymentMethodId() { return kbPaymentMethodId; }
        @Override public String getExternalPaymentMethodId() { return null; }
        @Override public boolean isDefaultPaymentMethod() { return false; }
        @Override public List<PluginProperty> getProperties() { return Collections.emptyList(); }
    }
}
