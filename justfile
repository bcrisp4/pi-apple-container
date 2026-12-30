check:
    npm run check

test:
    npm test

typecheck:
    npm run typecheck

image := "pi-sandbox:latest"

build-image:
    container build -t {{image}} .

integration:
    npm test -- --mode integration
