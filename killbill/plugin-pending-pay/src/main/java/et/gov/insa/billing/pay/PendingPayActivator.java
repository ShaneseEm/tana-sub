package et.gov.insa.billing.pay;

import java.util.Hashtable;

import org.killbill.billing.osgi.api.OSGIPluginProperties;
import org.killbill.billing.osgi.libs.killbill.KillbillActivatorBase;
import org.killbill.billing.payment.plugin.api.PaymentPluginApi;
import org.osgi.framework.BundleContext;

/** Registers the payment plugin with Kill Bill under the name used in payment-method creation. */
public class PendingPayActivator extends KillbillActivatorBase {

    public static final String PLUGIN_NAME = "insa-pending-pay";

    @Override
    public void start(final BundleContext context) throws Exception {
        super.start(context);
        // Secret shared with the (stub) provider. Real adapters read per-tenant config from Kill Bill.
        final String secret = configProperties.getString("et.gov.insa.billing.pay.notificationSecret");
        final PaymentPluginApi api = new PendingPaymentPluginApi(killbillAPI, new TransactionStore(), secret == null ? "dev-secret" : secret);
        final Hashtable<String, String> props = new Hashtable<>();
        props.put(OSGIPluginProperties.PLUGIN_NAME_PROP, PLUGIN_NAME);
        registrar.registerService(context, PaymentPluginApi.class, api, props);
    }
}
