const assert = require('chai').assert;
const fs = require('fs');
const path = require('path');

describe('Cost estimation workbook refinements', () => {
    const workbook = JSON.parse(fs.readFileSync(path.join(
        'Workbooks', 'Azure Security Center', 'Cost Estimation', 'CostEstimation.workbook'), 'utf8'));
    const parameters = new Map();
    const collect = items => items.forEach(item => {
        (item.content.parameters || []).forEach(parameter => parameters.set(parameter.name, parameter));
        if (item.content.items) collect(item.content.items);
    });
    collect(workbook.items);

    const resolve = (name, overrides = {}) => {
        const values = {
            pricingEnvironmentOverride: 'auto', detectedAzureCloud: '', pricingMode: 'live', ...overrides,
        };
        const read = key => {
            if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
            const parameter = parameters.get(key);
            assert.exists(parameter, key);
            if (!parameter.criteriaData) return parameter.value ?? '';
            const expand = text => text.replace(/\{([^}:]+)(?::\$\.([^}]+))?\}/g, (_, reference, jsonPath) => {
                const value = read(reference);
                return jsonPath
                    ? jsonPath.split('.').reduce((result, part) => result[part], JSON.parse(value))
                    : value ?? '';
            });
            const match = parameter.criteriaData.map(entry => entry.criteriaContext).find(criteria => {
                if (criteria.operator === 'Default') return true;
                const left = read(criteria.leftOperand);
                switch (criteria.operator) {
                    case '==': return left === criteria.rightVal;
                    case '!=': return left !== criteria.rightVal;
                    case 'is Empty': return left === undefined || left === null || left === '';
                    case 'regex': return new RegExp(criteria.rightVal).test(String(left));
                    default: assert.fail(`Unsupported operator: ${criteria.operator}`);
                }
            });
            assert.exists(match, key);
            const result = expand(match.resultVal);
            if (match.resultValType === 'expression') {
                const expression = /^([0-9.eE+-]+)(?: \* (\d+))?$/.exec(result);
                assert.isNotNull(expression, result);
                return Number(expression[1]) * Number(expression[2] || 1);
            }
            return result;
        };
        return read(name);
    };
    const livePrices = Object.fromEntries([...parameters.keys()]
        .filter(name => name.startsWith('livePrice_')).map(name => [name, 1]));

    it('uses exact live paid meters and offers an explicit snapshot fallback', () => {
        const find = name => workbook.items.find(item => item.name === name);
        const setup = find('Additional Information details');
        assert.strictEqual(setup.content.loadType, 'always');
        assert.isTrue(setup.content.exportParameters);
        const controls = find('Pricing and additional information').content.parameters;
        const selector = controls.find(parameter => parameter.name === 'pricingMode');
        const environment = controls.find(parameter => parameter.name === 'pricingEnvironmentOverride');
        const info = controls.find(parameter => parameter.name === 'showAdditionalInfo');
        assert.strictEqual(environment.label, 'Environment');
        assert.strictEqual(selector.value, 'live');
        assert.include(JSON.parse(selector.jsonData).map(option => option.value), 'fallback');
        assert.strictEqual(environment.value, 'auto');
        const environmentOptions = JSON.parse(environment.jsonData);
        assert.deepEqual(environmentOptions.map(({ value, label }) => ({ value, label })), [
            { value: 'auto', label: 'Auto-detect' },
            { value: 'commercial', label: 'Azure Commercial' },
            { value: 'azureGovernment', label: 'US Government' },
            { value: 'usDoD', label: 'US DOD' },
            { value: 'governmentSecret', label: 'Gov Secret' },
            { value: 'governmentTopSecret', label: 'Gov Top Secret' },
            { value: 'azureChina', label: '21Vianet (China)' },
        ]);
        assert.notMatch(environment.description, /Microsoft 365|GCC/i);
        assert.strictEqual(info.value, 'on');
        assert.include(JSON.parse(info.jsonData).map(option => option.value), 'off');
        const lookupGroup = find('Environment-specific live price lookups');
        assert.deepEqual(lookupGroup.conditionalVisibility, {
            parameterName: 'pricingCatalogAvailable', comparison: 'isEqualTo', value: '1',
        });
        assert.isTrue(lookupGroup.content.exportParameters);
        const lookups = lookupGroup.content.items.find(item => item.name === 'Live retail meters');
        assert.strictEqual(lookups.conditionalVisibility.value, 'live');
        const effective = find('Effective retail prices').content.parameters;
        assert.lengthOf(lookups.content.parameters, 24);
        assert.lengthOf(effective, 24);
        lookups.content.parameters.forEach(raw => {
            const query = JSON.parse(raw.query);
            assert.strictEqual(raw.queryType, 10);
            assert.include(query.url, 'https://prices.azure.com/api/retail/prices?');
            assert.deepEqual(query.transformers[0].settings, {
                tablePath: '$.Items',
                columns: [{ path: '$.unitPrice', columnid: 'unitPrice' }],
            });
            ['productName', 'skuName', 'meterName', 'armRegionName', 'priceType',
                'unitOfMeasure', 'tierMinimumUnits'].forEach(field => assert.include(query.url, field));
            const price = effective.find(item => item.name === raw.name.replace('livePrice_', 'price_'));
            assert.exists(price);
            assert.include(price.criteriaData.find(entry =>
                entry.criteriaContext.resultValType === 'expression').criteriaContext.resultVal, `{${raw.name}}`);
        });
        const guidance = setup.content.items.find(item => item.name === 'main text').content.json;
        assert.include(guidance, 'manual switch, not an automatic failover');
        assert.include(guidance, 'not a Microsoft quote');
        assert.include(guidance, 'Azure Government Secret');
        assert.include(guidance, 'Azure Government Top Secret');
        assert.notMatch(guidance, /Microsoft 365|GCC/i);
        const chinaSource = setup.content.items.find(item => item.name === 'China pricing source').content.json;
        assert.include(chinaSource, 'azure-retail-prices-china');
        assert.include(chinaSource, 'CNY');
        assert.include(chinaSource, 'not integrated');
    });

    it('defaults failed or unrecognized auto-detection to Commercial without overriding explicit choices', () => {
        const detect = workbook.items.find(item => item.name === 'Azure cloud detection').content.parameters[0];
        const query = JSON.parse(detect.query);
        assert.strictEqual(detect.queryType, 12);
        assert.strictEqual(query.path, '/metadata/endpoints');
        assert.deepEqual(query.urlParams, [{ key: 'api-version', value: 'latest' }]);
        assert.deepEqual(query.transformers[0].settings.columns, [{ path: '$.name', columnid: 'name' }]);
        assert.isFalse(detect.isRequired);
        assert.strictEqual(detect.value, '');
        [
            ['AzureCloud', 'commercial'],
            ['AzureUSGovernment', 'azureGovernment'],
            ['AzureChinaCloud', 'azureChina'],
        ].forEach(([detectedAzureCloud, expected]) => {
            assert.strictEqual(resolve('pricingEnvironment', { detectedAzureCloud }), expected);
            assert.strictEqual(resolve('pricingDetectionFallback', { detectedAzureCloud }), '0');
        });
        [undefined, null, '', 'UnexpectedCloud'].forEach(detectedAzureCloud => {
            assert.strictEqual(resolve('pricingEnvironment', { detectedAzureCloud }), 'commercial');
            assert.strictEqual(resolve('pricingDetectionFallback', { detectedAzureCloud }), '1');
        });
        ['commercial', 'azureGovernment', 'usDoD', 'governmentSecret', 'governmentTopSecret', 'azureChina']
            .forEach(pricingEnvironmentOverride => {
                assert.strictEqual(resolve('pricingEnvironment', {
                    detectedAzureCloud: 'AzureCloud', pricingEnvironmentOverride,
                }), pricingEnvironmentOverride);
                assert.strictEqual(resolve('pricingDetectionFallback', { pricingEnvironmentOverride }), '0');
            });
        const warning = workbook.items.find(item => item.name === 'Cloud detection fallback warning');
        assert.strictEqual(warning.content.style, 'warning');
        assert.include(warning.content.json, 'not a confirmed cloud detection');
        assert.deepEqual(warning.conditionalVisibility, {
            parameterName: 'pricingDetectionFallback', comparison: 'isEqualTo', value: '1',
        });
    });

    it('routes every live meter to its selected environment rather than applying a Government markup', () => {
        const lookups = workbook.items.find(item => item.name === 'Environment-specific live price lookups')
            .content.items[0].content.parameters;
        [
            ['commercial', 'Global', 'eastus'],
            ['azureGovernment', 'US Gov', 'usgovvirginia'],
        ].forEach(([pricingEnvironmentOverride, globalRegion, regionalRegion]) => {
            const inputs = { pricingEnvironmentOverride, ...livePrices };
            assert.strictEqual(resolve('pricingCatalogAvailable', inputs), '1');
            assert.strictEqual(resolve('pricingReady', inputs), '1');
            lookups.forEach(raw => {
                const query = JSON.parse(raw.query);
                const global = raw.name === 'livePrice_cspm' || raw.name.startsWith('livePrice_apis');
                const url = query.url.replace(/\{([^}]+)\}/g, (_, name) => resolve(name, inputs));
                assert.include(url, `armRegionName eq '${global ? globalRegion : regionalRegion}'`);
                assert.notInclude(url, '{');
            });
        });
        assert.closeTo(resolve('price_serversP2', {
            pricingEnvironmentOverride: 'commercial', livePrice_serversP2: 0.02,
        }), 14.6, 1e-10);
        assert.closeTo(resolve('price_serversP2', {
            pricingEnvironmentOverride: 'azureGovernment', livePrice_serversP2: 0.025,
        }), 18.25, 1e-10);
        assert.closeTo(resolve('price_apisP1', {
            pricingEnvironmentOverride: 'azureGovernment', livePrice_apisP1: 0.3425,
        }), 250.025, 1e-10);
        const guidance = workbook.items.find(item => item.name === 'US Government catalog guidance');
        assert.include(guidance.content.json, 'formally describes Commercial-cloud support');
        assert.include(guidance.content.json, 'not an authorized Government rate card');
    });

    it('never applies Commercial snapshots or stale live prices to unsupported environment selections', () => {
        ['usDoD', 'governmentSecret', 'governmentTopSecret', 'azureChina', 'otherSovereign', 'unknown']
            .forEach(pricingEnvironmentOverride => {
                ['live', 'fallback'].forEach(pricingMode => {
                    const inputs = { pricingEnvironmentOverride, pricingMode, ...livePrices };
                    assert.strictEqual(resolve('pricingCatalogAvailable', inputs), '0');
                    assert.strictEqual(resolve('pricingSnapshotSelected', inputs), '0');
                    assert.strictEqual(resolve('pricingReady', inputs), '0');
                    [...parameters.keys()].filter(name => name.startsWith('price_')).forEach(name => {
                        assert.strictEqual(resolve(name, inputs), '', name);
                    });
                });
            });
        const inputs = { pricingEnvironmentOverride: 'azureGovernment', pricingMode: 'fallback', ...livePrices };
        assert.strictEqual(resolve('pricingReady', inputs), '0');
        assert.strictEqual(resolve('price_cspm', inputs), '');
    });

    it('withholds totals for missing or invalid live rates without treating a valid zero rate as missing', () => {
        ['commercial', 'azureGovernment'].forEach(pricingEnvironmentOverride => {
            Object.keys(livePrices).forEach(name => {
                ['', undefined, null, -1, 'not-a-price', Infinity].forEach(value => {
                    const inputs = { ...livePrices, pricingEnvironmentOverride, [name]: value };
                    assert.strictEqual(resolve(name.replace('livePrice_', 'price_'), inputs), '');
                    assert.strictEqual(resolve('pricingReady', inputs), '0');
                });
                assert.strictEqual(resolve('pricingReady', {
                    ...livePrices, pricingEnvironmentOverride, [name]: 0,
                }), '1');
            });
        });
    });

    it('shows only one cloud scope and plan filter at a time', () => {
        const tabs = workbook.items.find(item => item.name === 'Cloud scope tabs');
        assert.strictEqual(tabs.content.style, 'tabs');
        assert.deepEqual(tabs.content.links.map(link => link.linkLabel), ['Azure', 'AWS', 'GCP']);

        const expected = {
            subscriptionGroup: {
                Azure: ['Subscriptions', 'azurePlans'],
                AWS: ['AWSSecurityConnectors', 'awsPlans'],
                GCP: ['GCPSecurityConnectors', 'gcpPlans'],
            },
            tenantGroup: {
                Azure: ['azureTenantPlans'],
                AWS: ['awsTenantPlans'],
                GCP: ['gcpTenantPlans'],
            },
        };
        Object.entries(expected).forEach(([groupName, clouds]) => {
            const tenant = groupName === 'tenantGroup';
            const group = workbook.items.find(item => item.name === groupName);
            assert.deepEqual(group.conditionalVisibility, {
                parameterName: 'istenantlevel',
                comparison: 'isEqualTo',
                value: tenant ? '1' : '0',
            });
            const setup = group.content.items
                .find(item => item.name === 'Scope and plan setup');
            assert.notProperty(setup, 'conditionalVisibility');
            Object.entries(clouds).forEach(([cloud, parameterNames]) => {
                const filters = setup.content.items.find(item => item.name === `${cloud} scope filters`);
                assert.deepEqual(filters.content.parameters.map(parameter => parameter.name), parameterNames);
                assert.deepEqual(filters.conditionalVisibilities.map(condition =>
                    [condition.parameterName, condition.value]), [
                    ['istenantlevel', tenant ? '1' : '0'],
                    ['cloudFilterTab', cloud],
                ]);
            });
        });
    });

    it('uses each subscription API plan and keeps usage recommendations separate', () => {
        ['subscriptionGroup', 'tenantGroup'].forEach(groupName => {
            const group = workbook.items.find(item => item.name === groupName);
            const estimate = group.content.items.find(item => item.name === 'Defender for API estimate');
            const serialized = JSON.stringify(estimate);
            assert.notInclude(serialized, 'WhatIf');
            assert.notInclude(serialized, 'azureAPIPlanVal');
            assert.notInclude(serialized, 'azureAPIMonthlyPrice');
            assert.notInclude(serialized, 'Apply plan to overall estimate');
            assert.notInclude(serialized, 'what-if dropdown');
            const setup = group.content.items.find(item => item.name === 'Scope and plan setup');
            assert.notInclude(setup.content.items.map(item => item.name), 'Applied Defender for API plan');
            const costs = estimate.content.items.find(item => item.name === 'Defender for APIs subscription costs');
            assert.include(costs.content.query, 'properties.subPlan');
            assert.include(costs.content.query, 'price_apisP1');
            assert.include(costs.content.query, 'price_apisP5');
            assert.lengthOf(costs.content.query.match(/\|\s*join\b/gi) || [], 1);
            assert.notInclude(costs.content.query, 'resourcecontainers');
            assert.include(costs.content.query, '| project Subscription, ApiManagementServices');
            assert.include(costs.content.gridSettings.labelSettings.map(label => label.columnId), 'Subscription');
            assert.notInclude(costs.content.gridSettings.labelSettings.map(label => label.columnId), 'SubscriptionName');
            assert.include(costs.content.query, '| order by Subscription asc');
            assert.notInclude(costs.content.query, 'SubscriptionName');
            const comparison = estimate.content.items.find(item => item.name === 'Defender for API plan comparison');
            assert.include(comparison.content.query, 'Recommendation');
            assert.notInclude(comparison.content.query, 'Selected');
            assert.notInclude(JSON.stringify(comparison.content.gridSettings.labelSettings), 'Selected');
            const gridName = groupName === 'tenantGroup' ? 'pricing grid - tenant' : 'pricing grid';
            const pricingGrid = group.content.items.find(item => item.name === gridName);
            assert.include(pricingGrid.content.query, 'ApiPricingTier');
            assert.include(pricingGrid.content.query, 'ApiSubPlan');
            assert.include(pricingGrid.content.query, 'real(null)');
            ['pricing grid sum', gridName].forEach(name => {
                const query = group.content.items.find(item => item.name === name).content.query;
                const plans = groupName === 'tenantGroup' ? 'azureTenantPlans' : 'azurePlans';
                assert.include(query, `selectedPlans = tolower('{${plans}}')`);
                assert.include(query, `tolower('{${plans}}') contains "microsoft.resources/subscriptions"`);
                assert.notInclude(query, `tolower('${plans}')`);
                assert.lengthOf(query.match(/\|\s*join\b/gi) || [], 1);
                assert.lengthOf(query.match(/\|\s*union\b/gi) || [], 1);
                assert.include(query, '| union resourcecontainers');
                assert.include(query, 'sum(apiServiceCount)');
                assert.include(query, 'subscriptions/[^/]+/providers/microsoft\\.security/pricings/api$');
            });
        });
    });

    it('selects the right source and converts only hourly prices', () => {
        const price = (name, pricingMode, value) => resolve(`price_${name}`, {
            pricingMode, [`livePrice_${name}`]: value,
        });
        assert.closeTo(price('storage', 'live', 0.0134), 9.782, 1e-10);
        assert.strictEqual(price('storage', 'fallback', 0.0134), '10');
        assert.closeTo(price('apisP1', 'live', 0.274), 200.02, 1e-10);
        assert.strictEqual(price('apisOverageP1', 'live', 0.0002), 0.0002);
        assert.strictEqual(price('apisOverageP1', 'fallback', 0), '0.0002');
        assert.closeTo(price('mariadb', 'live', 0.0202), 14.746, 1e-10);
        assert.strictEqual(price('mariadb', 'fallback', 0), '15');
        assert.strictEqual(resolve('pricingReady', { pricingMode: 'fallback' }), '1');
        const status = workbook.items.find(item => item.name === 'Pricing source status');
        assert.notProperty(status, 'conditionalVisibility');
        assert.include(status.content.json, '{pricingMode}');
        assert.include(status.content.json, '{pricingEnvironmentLabel}');
        const notice = workbook.items.find(item => item.name === 'Pricing availability notice');
        assert.isAbove(workbook.items.indexOf(notice),
            workbook.items.findIndex(item => item.name === 'Pricing availability'));
        assert.deepEqual(notice.conditionalVisibility, {
            parameterName: 'pricingReady', comparison: 'isEqualTo', value: '0',
        });
    });

    it('gates all cloud cost panels and totals on complete environment-specific rates', () => {
        ['subscriptionGroup', 'tenantGroup'].forEach(groupName => {
            const items = workbook.items.find(item => item.name === groupName).content.items;
            const find = name => items.find(item => item.name === name);
            const azureGrid = find(groupName === 'tenantGroup' ? 'pricing grid - tenant' : 'pricing grid');
            const azureTotal = find(groupName === 'tenantGroup'
                ? 'pricing grid with total - tenant' : 'pricing grid with total hidden');
            [azureGrid, azureTotal, find('Grand total'), find('Defender for API estimate')].forEach(item => {
                assert.deepEqual(item.conditionalVisibility, {
                    parameterName: 'pricingReady', comparison: 'isEqualTo', value: '1',
                });
            });
            items.filter(item => item.name.includes('pricing grid')).forEach(item => {
                assert.deepEqual(item.conditionalVisibility, {
                    parameterName: 'pricingReady', comparison: 'isEqualTo', value: '1',
                }, item.name);
            });
            const serverless = find('Environment-priced serverless CSPM estimates');
            assert.deepEqual(serverless.conditionalVisibility, {
                parameterName: 'pricingReady', comparison: 'isEqualTo', value: '1',
            });
            assert.strictEqual(serverless.content.items[0].conditionalVisibility.parameterName,
                'serverlessComponentsIncluded');
            const storage = find('Environment-priced Defender for Storage estimate');
            assert.deepEqual(storage.conditionalVisibility, {
                parameterName: 'pricingReady', comparison: 'isEqualTo', value: '1',
            });
            assert.strictEqual(storage.content.items[0].conditionalVisibility.parameterName, 'azureIsStorage');
        });
    });

    ['subscriptionGroup', 'tenantGroup'].forEach(groupName => {
        const items = workbook.items.find(item => item.name === groupName).content.items;
        const find = name => items.find(item => item.name === name);
        const tenant = groupName === 'tenantGroup';

        it(`${groupName} defaults serverless to included and preserves the CSPM subtotal`, () => {
            const setup = find('Scope and plan setup');
            assert.strictEqual(setup.content.loadType, 'always');
            assert.isTrue(setup.content.exportParameters);
            const setupItems = setup.content.items;
            const apiIndex = setupItems.findIndex(item => item.name === 'Defender for APIs inclusion');
            const controls = setupItems.find(item => item.name === 'CSPM serverless controls');
            assert.strictEqual(setupItems[apiIndex + 1], controls);
            controls.content.parameters.forEach(parameter => {
                assert.strictEqual(parameter.value, '1');
                assert.strictEqual(JSON.parse(parameter.jsonData).find(option => option.selected).value, '1');
            });
            const grid = find(tenant ? 'pricing grid - tenant' : 'pricing grid').content.query;
            assert.include(grid, 'SLPKnown / 8.0');
            assert.include(grid, 'SLCKnown / 2.0');
            assert.include(grid, 'CspmEstimatedPriceFull = coalesce(todouble(CspmEstimatedPriceFull), 0.0) + ServerlessKnownCost');
            assert.include(grid, 'ServerlessEstimateStatus = iff(SLPMissing + SLCMissing > 0, "Incomplete", "")');
            const visible = find(tenant ? 'pricing grid with total - tenant' : 'pricing grid with total hidden').content;
            const columns = JSON.parse(visible.query).projectRename;
            assert.includeMembers(columns.map(column => column.mergedName),
                ['Defender CSPM', 'ServerlessProtectionCost', 'ServerlessContainersCost', 'ServerlessEstimateStatus']);
            const total = columns.find(column => column.mergedName === 'Total for subscription');
            const expression = total.newItemData[0].criteriaContext.resultVal;
            assert.include(expression, '["Defender CSPM"]');
            assert.notInclude(expression, 'ServerlessProtectionCost');
            assert.notInclude(expression, 'ServerlessContainersCost');
        });

        it(`${groupName} keeps unavailable AWS inventory distinct from a zero cost`, () => {
            const source = find(tenant ? 'aws pricing grid - tenant' : 'aws pricing grid').content.query;
            assert.include(source, 'iff(SLPMissing > 0, "Not estimated", "")');
            assert.include(source, 'iff(SLCMissing > 0, "Not estimated", "")');
            const grid = find(tenant ? 'aws pricing grid with total - tenant' : 'aws pricing grid with total hidden').content;
            const format = grid.gridSettings.formatters.find(f => f.columnMatch === 'Defender CSPM');
            assert.strictEqual(format.formatOptions.thresholdsGrid[0].thresholdValue, '0');
            assert.isAtLeast(format.numberFormat.options.maximumFractionDigits, 4);
        });

        it(`${groupName} uses configured scanning settings and separates associated charges`, () => {
            const storage = find('Environment-priced Defender for Storage estimate').content.items[0];
            assert.strictEqual(storage.conditionalVisibility.parameterName, 'azureIsStorage');
            const steps = storage.content.items;
            const guidance = steps.find(item => item.name === 'Defender for Storage cost guidance').content.json;
            assert.include(guidance, 'not included');
            const metrics = steps.find(item => item.name === 'Shared activity metrics');
            assert.deepEqual(metrics.conditionalVisibility, {
                parameterName: 'storageEstimateAccounts', comparison: 'isNotEqualTo',
            });
            assert.strictEqual(metrics.content.resourceParameter, 'storageEstimateAccounts');
            assert.strictEqual(metrics.content.metrics.length, 4);
            assert.strictEqual(metrics.content.metrics.find(metric => metric.columnName === 'eventgrid').metric,
                'microsoft.storage/storageaccounts/blobservices-Transaction-Transactions');
            const comparison = steps.find(item => item.name === 'Storage cost estimates');
            const columns = JSON.parse(comparison.content.query).projectRename;
            const formula = name => columns.find(column => column.mergedName === name)
                .newItemData.at(-1).criteriaContext.resultVal;
            assert.notInclude(JSON.stringify(steps), 'storageEstimateScanningCapGB');
            const scanningSettings = steps.find(item => item.name === 'Storage scanning configuration');
            assert.include(scanningSettings.content.query, 'OnUploadMalwareScanning');
            assert.include(scanningSettings.content.query, 'CapGBPerMonthPerStorageAccount');
            assert.include(scanningSettings.content.query, 'isEnabled');
            assert.notMatch(scanningSettings.content.query, /\blet\s+\w+\s*=/i);
            assert.include(scanningSettings.content.query, '| join kind=leftouter (');
            assert.include(scanningSettings.content.query, '| where id in~ ({storageEstimateAccounts})');
            const picker = steps.find(item => item.name === 'Defender for Storage planning parameters')
                .content.parameters.find(parameter => parameter.name === 'storageEstimateAccounts');
            assert.deepEqual(picker.value, ['value::all']);
            assert.notProperty(picker, 'defaultValue');
            assert.exists(steps.find(item => item.name === 'Storage selection required'));
            assert.strictEqual(steps.find(item => item.name === 'Storage cost estimates')
                .conditionalVisibility.parameterName, 'storageEstimateAccounts');
            const billableScan = columns.find(column => column.mergedName === 'Estimated billable scanning GB')
                .newItemData.map(entry => entry.criteriaContext);
            assert.include(billableScan.map(rule => rule.operator), 'Default');
            assert.isTrue(billableScan.some(rule => rule.leftOperand === 'Malware scanning enabled'
                && rule.rightVal === 'false' && rule.resultVal === '0'));
            assert.isTrue(billableScan.some(rule => rule.leftOperand === 'Configured scanning cap GB/month'
                && rule.operator === 'is Empty'));
            assert.include(formula('EstimatedMonthlyTransactions'), '30');
            const overage = columns.find(column => column.mergedName === 'OverageTransactions').newItemData;
            assert.strictEqual(overage.find(entry => entry.criteriaContext.operator === '>=').criteriaContext.rightVal, '73000000');
            assert.include(overage.find(entry => entry.criteriaContext.operator === '>=').criteriaContext.resultVal, '73000000');
            assert.include(formula('StorageAccountCost'), '{price_storage}');
            assert.include(formula('OverageFee'), '{price_storageOverage} * {discountToMultiplyVal}');
            assert.include(formula('Estimated malware scanning cost'), '{price_storageScan} * {discountToMultiplyVal}');
            assert.include(formula('EstimatedMonthlyGigaBytes'), '1073741824');

            const indexMetrics = steps.find(item => item.name === 'Index tag metrics');
            assert.strictEqual(indexMetrics.content.resourceParameter, 'storageEstimateAccounts');
            assert.strictEqual(indexMetrics.content.metrics[0].columnName, 'indextags');
            const scanning = steps.find(item => item.name === 'Malware Protection Associated Costs');
            assert.deepEqual(scanning.conditionalVisibilities, [
                { parameterName: 'storageEstimateAccounts', comparison: 'isNotEqualTo' },
                { parameterName: 'pricingEnvironment', comparison: 'isEqualTo', value: 'commercial' },
            ]);
            const scanningQuery = JSON.parse(scanning.content.query);
            assert.deepEqual(scanningQuery.merges.map(merge => [merge.leftTable, merge.rightTable]),
                [['Shared activity metrics', 'Index tag metrics']]);
            const scanningColumns = scanningQuery.projectRename;
            assert.includeMembers(scanningColumns.map(column => column.mergedName), [
                'Event Grid Associated Cost', 'Read Operations Associated Cost',
                'Index Tags Associated Cost', 'Total Estimated Associated Cost',
            ]);
            assert.include(JSON.stringify(scanningColumns), '0.60');
            assert.include(JSON.stringify(scanningColumns), '0.005');
            assert.include(JSON.stringify(scanningColumns), '0.03');
            assert.include(guidance, 'not live Azure Retail Prices API results');
            assert.include(guidance, 'Event Grid is gross');
        });

        it(`${groupName} reports trial status by subscription and workload`, () => {
            const trials = find('Defender plan trial availability');
            const table = trials.content.items.find(item =>
                item.name === 'Trial availability by subscription and workload');
            const query = table.content.query;
            assert.include(query, 'freeTrialRemainingTime');
            assert.include(query, 'pt0s');
            assert.include(query, 'Available - remaining time reported');
            assert.include(query, 'Unknown - verify in portal');
            assert.include(query, 'storageaccounts');
            assert.include(query, 'opensourcerelationaldatabases');
            assert.include(query, 'containerregistry');
            assert.notMatch(query, /\blet\s+\w+\s*=/i);
            assert.notInclude(query, 'datatable(');
            assert.include(query, '| mv-expand WorkloadItem = Workloads');
            assert.lengthOf(query.match(/\|\s*join\b/gi) || [], 1);
            assert.include(trials.content.items[0].content.json, 'AWS trials are per account');
            assert.include(trials.content.items[0].content.json, 'GCP trials per project');
            if (tenant) {
                assert.deepEqual(table.content.crossComponentResources, ['value::tenant']);
            } else {
                assert.deepEqual(table.content.crossComponentResources, ['{Subscriptions}']);
            }
        });

        it(`${groupName} applies the corresponding database meter to each database type`, () => {
            const query = find(tenant ? 'pricing grid - tenant' : 'pricing grid').content.query;
            assert.include(query, 'sumif(ossDatabaseCount, type startswith "microsoft.dbformysql/")');
            assert.include(query, 'coalesce(MySqlCount, 0) * todouble({price_mysql})');
            assert.include(query, 'coalesce(PostgresCount, 0) * todouble({price_postgresql})');
            assert.include(query, 'coalesce(MariaCount, 0) * todouble({price_mariadb})');
        });
    });
});
