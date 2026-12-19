import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

export const envSchema = z.object({
    NODE_ENV: z.enum(["development","production"]).default("development"),
    DATABASE_URL: z.string(),
    RABBITMQ_URL: z.url(),
    HEALTH_PORT: z.coerce.number(),
    KUBERNETES_NAMESPACE: z.string().min(1).default("forgepods"),
    AWS_REGION: z.string().min(1),
    WORKSPACE_S3_BUCKET: z.string().min(1),
    // Older development .env files used the stock CLI, which cannot run snapshots.
    WORKSPACE_STORAGE_IMAGE: z.preprocess(
        value => value === "amazon/aws-cli:2" ? undefined : value,
        z.string().min(1)
            .refine(image => !/^(?:docker.io\/)?amazon\/aws-cli(?:[:@]|$)/.test(image),
                "Use the ForgePods snapshot image")
            .default("forgepods-storage:snapshots-v1"),
    ),
    WORKSPACE_SERVICE_ACCOUNT_NAME: z
        .string()
        .min(1)
        .default("forgepods-workspace"),
    WORKSPACE_RUNTIME_CLASS: z.string().max(63).regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).optional(),
    WORKSPACE_BASE_DOMAIN: z.string().min(1),
    KUBERNETES_INGRESS_CLASS: z.string().min(1).default("nginx"),
    WORKSPACE_TLS_SECRET_NAME: z.preprocess(
        (value) => (value === "" ? undefined : value),
        z.string().min(1).optional(),
    ),
    WORKSPACE_SYNC_INTERVAL_SECONDS: z.coerce
        .number()
        .int()
        .positive()
        .default(60),
    RECONCILIATION_INTERVAL_SECONDS: z.coerce
        .number()
        .int()
        .positive()
        .default(30),
}).refine(config => config.NODE_ENV !== "production" || config.WORKSPACE_RUNTIME_CLASS, {
    path: ["WORKSPACE_RUNTIME_CLASS"],
    message: "Configure an installed sandbox RuntimeClass before starting the production worker",
});

export type EnvType = z.infer<typeof envSchema>;

const parsedEnv = envSchema.safeParse(process.env);

if(!parsedEnv.success){
    throw new Error(JSON.stringify(parsedEnv.error.issues, null, 2));
};

export const env = parsedEnv.data;
