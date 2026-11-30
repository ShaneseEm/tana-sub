package et.gov.insa.billing.pay;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;

import org.killbill.billing.account.api.Account;
import org.killbill.billing.catalog.api.Currency;
import org.killbill.billing.osgi.libs.killbill.OSGIKillbillAPI;
import org.killbill.billing.payment.api.PaymentMethodPlugin;
import org.killbill.billing.payment.api.PaymentOptions;
import org.killbill.billing.payment.api.PluginProperty;
import org.killbill.billing.payment.api.TransactionType;
import org.killbill.billing.payment.plugin.api.GatewayNotification;
import org.killbill.billing.payment.plugin.api.HostedPaymentPageFormDescriptor;
import org.killbill.billing.payment.plugin.api.PaymentMethodInfoPlugin;
import org.killbill.billing.payment.plugin.api.PaymentPluginApi;
import org.killbill.billing.payment.plugin.api.PaymentPluginApiException;
import org.killbill.billing.payment.plugin.api.PaymentPluginStatus;
import org.killbill.billing.payment.plugin.api.PaymentTransactionInfoPlugin;
import org.killbill.billing.util.callcontext.CallContext;
import org.killbill.billing.util.callcontext.TenantContext;
import org.killbill.billing.util.entity.Pagination;

/**
 * Redirect-style payment adapter (the shape Telebirr and CBE Birr need): a purchase starts PENDING and only a
 * verified provider notification makes it final. Covers SRS spike test 2 and PAY-4/5/6.
 */
public class PendingPaymentPluginApi implements PaymentPluginApi {

    private static final PaymentOptions INVOICE_PAYMENT = new PaymentOptions() {
        @Override
        public boolean isExternalPayment() {
            return false;
        }

        @Override
        public List<String> getPaymentControlPluginNames() {
            return Collections.singletonList("__INVOICE_PAYMENT_CONTROL_PLUGIN__");
        }
    };

    private final OSGIKillbillAPI killbillAPI;
    private final TransactionStore store;
    private final String notificationSecret;

    public PendingPaymentPluginApi(final OSGIKillbillAPI killbillAPI, final TransactionStore store, final String notificationSecret) {
        this.killbillAPI = killbillAPI;
        this.store = store;
        this.notificationSecret = notificationSecret;
    }

    @Override
    public PaymentTransactionInfoPlugin purchasePayment(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId,
                                                        final UUID kbPaymentMethodId, final BigDecimal amount, final Currency currency,
                                                        final Iterable<PluginProperty> properties, final CallContext context) {
        // Real adapter: create the order at the provider here and return its reference + checkout URL.
        return toInfo(store.create(kbAccountId, kbPaymentId, kbTransactionId, TransactionType.PURCHASE, amount, currency, PaymentPluginStatus.PENDING));
    }

    @Override
    public GatewayNotification processNotification(final String notification, final Iterable<PluginProperty> properties,
                                                   final CallContext context) throws PaymentPluginApiException {
        final Notification n;
        try {
            n = Notification.parseAndVerify(notification, notificationSecret);
        } catch (final IllegalArgumentException e) {
            throw new PaymentPluginApiException("notification rejected", e.getMessage());
        }
        final TransactionStore.Tx tx = store.get(n.kbTransactionId);
        if (tx == null) {
            throw new PaymentPluginApiException("notification rejected", "unknown transaction");
        }
        // PAY-5: the notified amount and currency must match what Kill Bill asked for.
        final boolean amountOk;
        try {
            amountOk = new BigDecimal(n.amount).compareTo(tx.amount) == 0 && tx.currency.name().equals(n.currency);
        } catch (final NumberFormatException e) {
            throw new PaymentPluginApiException("notification rejected", "bad amount");
        }
        if (!amountOk) {
            throw new PaymentPluginApiException("notification rejected", "amount or currency mismatch");
        }
        // Real adapter: re-query the provider for final status here before trusting the notification (PAY-4).
        final PaymentPluginStatus finalStatus = n.success ? PaymentPluginStatus.PROCESSED : PaymentPluginStatus.ERROR;
        if (store.finalizeOnce(tx, finalStatus)) {
            try {
                final Account account = killbillAPI.getAccountUserApi().getAccountById(tx.kbAccountId, context);
                // The invoice control plugin is what credits the invoice; without it only the payment changes state.
                killbillAPI.getPaymentApi().notifyPendingTransactionOfStateChangedWithPaymentControl(account, tx.kbTransactionId, n.success, INVOICE_PAYMENT, context);
            } catch (final Exception e) {
                // Kill Bill's janitor will still pick the final status up from getPaymentInfo.
                throw new PaymentPluginApiException("could not update Kill Bill", e.getMessage());
            }
        }
        // Duplicate or late notification: acknowledged, nothing credited twice.
        return new Models.Ack(tx.kbPaymentId);
    }

    @Override
    public List<PaymentTransactionInfoPlugin> getPaymentInfo(final UUID kbAccountId, final UUID kbPaymentId,
                                                             final Iterable<PluginProperty> properties, final TenantContext context) {
        final List<PaymentTransactionInfoPlugin> out = new ArrayList<>();
        for (final TransactionStore.Tx tx : store.forPayment(kbPaymentId)) {
            out.add(toInfo(tx));
        }
        return out;
    }

    @Override
    public PaymentTransactionInfoPlugin refundPayment(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId,
                                                      final UUID kbPaymentMethodId, final BigDecimal amount, final Currency currency,
                                                      final Iterable<PluginProperty> properties, final CallContext context) {
        // Stub provider refunds instantly. The approval workflow (PAY-7) lives in the platform, before this call.
        return toInfo(store.create(kbAccountId, kbPaymentId, kbTransactionId, TransactionType.REFUND, amount, currency, PaymentPluginStatus.PROCESSED));
    }

    @Override
    public HostedPaymentPageFormDescriptor buildFormDescriptor(final UUID kbAccountId, final Iterable<PluginProperty> customFields,
                                                               final Iterable<PluginProperty> properties, final CallContext context) {
        // Real adapter: the provider's hosted checkout URL for this order.
        return new Models.Checkout(kbAccountId, "https://checkout.invalid/pending-pay");
    }

    // --- Payment methods: redirect channels store nothing, so one placeholder method per account is enough. ---

    @Override
    public void addPaymentMethod(final UUID kbAccountId, final UUID kbPaymentMethodId, final PaymentMethodPlugin paymentMethodProps,
                                 final boolean setDefault, final Iterable<PluginProperty> properties, final CallContext context) {
    }

    @Override
    public void deletePaymentMethod(final UUID kbAccountId, final UUID kbPaymentMethodId, final Iterable<PluginProperty> properties, final CallContext context) {
    }

    @Override
    public PaymentMethodPlugin getPaymentMethodDetail(final UUID kbAccountId, final UUID kbPaymentMethodId,
                                                      final Iterable<PluginProperty> properties, final TenantContext context) {
        return new Models.Method(kbPaymentMethodId);
    }

    @Override
    public void setDefaultPaymentMethod(final UUID kbAccountId, final UUID kbPaymentMethodId, final Iterable<PluginProperty> properties, final CallContext context) {
    }

    @Override
    public List<PaymentMethodInfoPlugin> getPaymentMethods(final UUID kbAccountId, final boolean refreshFromGateway,
                                                           final Iterable<PluginProperty> properties, final CallContext context) {
        return Collections.emptyList();
    }

    @Override
    public void resetPaymentMethods(final UUID kbAccountId, final List<PaymentMethodInfoPlugin> paymentMethods,
                                    final Iterable<PluginProperty> properties, final CallContext context) {
    }

    // --- Not supported by redirect wallets. ---

    @Override
    public PaymentTransactionInfoPlugin authorizePayment(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId,
                                                         final UUID kbPaymentMethodId, final BigDecimal amount, final Currency currency,
                                                         final Iterable<PluginProperty> properties, final CallContext context) throws PaymentPluginApiException {
        throw unsupported("authorize");
    }

    @Override
    public PaymentTransactionInfoPlugin capturePayment(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId,
                                                       final UUID kbPaymentMethodId, final BigDecimal amount, final Currency currency,
                                                       final Iterable<PluginProperty> properties, final CallContext context) throws PaymentPluginApiException {
        throw unsupported("capture");
    }

    @Override
    public PaymentTransactionInfoPlugin voidPayment(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId,
                                                    final UUID kbPaymentMethodId, final Iterable<PluginProperty> properties,
                                                    final CallContext context) throws PaymentPluginApiException {
        throw unsupported("void");
    }

    @Override
    public PaymentTransactionInfoPlugin creditPayment(final UUID kbAccountId, final UUID kbPaymentId, final UUID kbTransactionId,
                                                      final UUID kbPaymentMethodId, final BigDecimal amount, final Currency currency,
                                                      final Iterable<PluginProperty> properties, final CallContext context) throws PaymentPluginApiException {
        throw unsupported("credit");
    }

    @Override
    public Pagination<PaymentTransactionInfoPlugin> searchPayments(final String searchKey, final Long offset, final Long limit,
                                                                   final Iterable<PluginProperty> properties, final TenantContext context) throws PaymentPluginApiException {
        throw unsupported("searchPayments");
    }

    @Override
    public Pagination<PaymentMethodPlugin> searchPaymentMethods(final String searchKey, final Long offset, final Long limit,
                                                                final Iterable<PluginProperty> properties, final TenantContext context) throws PaymentPluginApiException {
        throw unsupported("searchPaymentMethods");
    }

    private static PaymentPluginApiException unsupported(final String op) {
        return new PaymentPluginApiException("unsupported", op + " is not supported by redirect payment channels");
    }

    private static PaymentTransactionInfoPlugin toInfo(final TransactionStore.Tx tx) {
        return new Models.TxInfo(tx);
    }
}
