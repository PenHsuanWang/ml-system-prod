// The Mongo image runs this once while initializing an empty data volume.
const identity = db.getSiblingDB(process.env.MONGO_INITDB_DATABASE);
identity.createUser({
    user: "ml-identity",
    pwd: process.env.ML_MONGO_APP_PASSWORD,
    roles: [{ role: "readWrite", db: identity.getName() }],
});
identity.createRole({
    role: "datasetBuildLookup",
    roles: [],
    privileges: [
        { resource: { db: identity.getName(), collection: "identity_users" }, actions: ["find"] },
    ],
});
identity.createUser({
    user: "dataset-build",
    pwd: process.env.ML_MONGO_LOOKUP_PASSWORD,
    roles: [{ role: "datasetBuildLookup", db: identity.getName() }],
});
