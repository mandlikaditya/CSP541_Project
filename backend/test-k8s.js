const k8s = require('@kubernetes/client-node');
const kc = new k8s.KubeConfig();
kc.loadFromDefault();
const k8sApi = kc.makeApiClient(k8s.CoreV1Api);
k8sApi.listNamespacedPod({ namespace: 'sock-shop' }).then((res) => {
    console.log(`Found ${res.items.length} pods in sock-shop namespace.`);
    res.items.forEach(pod => {
        console.log(`- ${pod.metadata.name} (${pod.status.phase})`);
    });
}).catch(console.error);

const metricsClient = new k8s.Metrics(kc);
metricsClient.getPodMetrics('sock-shop').then(res => {
    console.log(`Found metrics for ${res.items.length} pods.`);
}).catch(e => console.log('Metrics error:', e.message));
